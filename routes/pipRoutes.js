// routes/pipRoutes.js  Performance Improvement Plan (separate module)
//
// Flow:  System alert -> HR verifies + recommends -> Admin approves -> 30-day PIP (HR adds reviews)
//        -> HR closes it (successful / extend / unsuccessful).
// Nothing here changes KPI scores, reviews or employee records. The PIP module only reads them.
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const Pip = require('../models/Pip');
const PipConfig = require('../models/PipConfig');
const auth = require('../middleware/auth');
const hrOnly = require('../middleware/hrOnly');
const adminOnly = require('../middleware/adminOnly');
const { createNotification } = require('../helpers/notificationHelper');
const { getPipConfig, runEvaluation, recentMonthlyScores } = require('../helpers/pipEvaluator');

const DAY = 24 * 60 * 60 * 1000;
// calendar-day helpers (Day 1 = the day the PIP started)
const startOfDay = (x) => { const t = new Date(x); t.setHours(0, 0, 0, 0); return t; };
const dayOf = (date, start) => Math.round((startOfDay(date) - startOfDay(start)) / DAY) + 1;
const parseDateOnly = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);   // noon, so the date never shifts with time zones
  return Number.isNaN(d.getTime()) ? null : d;
};
const isId = (v) => mongoose.isValidObjectId(v);
const actorName = (req) => req.user?.name || req.user?.email || req.user?.role || 'User';
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const text = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const addHistory = (pip, req, action, note = '') =>
  pip.history.push({ by: actorName(req), role: req.user?.role || '', action, note: text(note, 500) });

async function tellEmployee(pip, title, message) {
  await createNotification({
    recipient_id: String(pip.employee_id), recipient_role: 'employee', type: 'general', title, message, link: '/employee/pip',
  });
}

async function loadPip(req, res, allowed) {
  if (!isId(req.params.id)) { fail(res, 400, 'Invalid id'); return null; }
  const pip = await Pip.findById(req.params.id);
  if (!pip) { fail(res, 404, 'PIP not found'); return null; }
  if (allowed && !allowed.includes(pip.status)) { fail(res, 400, `This PIP is "${pip.status}", action not allowed`); return null; }
  return pip;
}

/* ───────────── rules (config) ───────────── */
router.get('/config', auth, hrOnly, async (req, res) => {
  try { res.json({ success: true, data: await getPipConfig(), can_edit: req.user.role === 'admin' }); }
  catch (e) { fail(res, 500, e.message); }
});

router.put('/config', auth, adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const num = (v, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : null; };
    const list = (v) => Array.isArray(v) && v.length && v.every(x => Number.isFinite(Number(x)) && Number(x) > 0) ? v.map(Number) : null;
    const set = {
      enabled: typeof b.enabled === 'boolean' ? b.enabled : null,
      trigger_below_pct: num(b.trigger_below_pct, 1, 100),
      trigger_consecutive_months: num(b.trigger_consecutive_months, 1, 12),
      critical_below_pct: num(b.critical_below_pct, 0, 100),
      lookback_months: num(b.lookback_months, 1, 12),
      duration_days: num(b.duration_days, 7, 180),
      target_pct: num(b.target_pct, 1, 100),
      review_days: list(b.review_days),
      extension_days: list(b.extension_days),
    };
    for (const k of Object.keys(set)) if (set[k] === null) delete set[k];
    const cur = { ...(await getPipConfig()), ...set };
    if (cur.critical_below_pct >= cur.trigger_below_pct) return fail(res, 400, 'Critical % must be lower than the trigger %');
    set.updated_by_name = actorName(req);
    const saved = await PipConfig.findOneAndUpdate({ key: 'main' }, { $set: set }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    res.json({ success: true, data: saved, can_edit: true });
  } catch (e) { fail(res, 500, e.message); }
});

/* ───────────── lists ───────────── */
router.get('/summary', auth, hrOnly, async (req, res) => {
  try {
    const rows = await Pip.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]);
    const counts = Object.fromEntries(rows.map(r => [r._id, r.n]));
    res.json({ success: true, data: counts });
  } catch (e) { fail(res, 500, e.message); }
});

router.get('/', auth, hrOnly, async (req, res) => {
  try {
    const q = {};
    if (req.query.status) q.status = { $in: String(req.query.status).split(',') };
    const list = await Pip.find(q).sort({ createdAt: -1 }).select('-history').lean();
    res.json({ success: true, total: list.length, data: list });
  } catch (e) { fail(res, 500, e.message); }
});

router.post('/evaluate', auth, hrOnly, async (req, res) => {
  try { res.json({ success: true, data: await runEvaluation() }); }
  catch (e) { fail(res, 500, e.message); }
});

/* ───────────── employee side (own PIP only) ───────────── */
const EMP_VISIBLE = ['active', 'extended', 'successful', 'unsuccessful'];

router.get('/my', auth, async (req, res) => {
  try {
    if (!isId(req.user?.id)) return res.json({ success: true, data: [] });
    const list = await Pip.find({ employee_id: req.user.id, status: { $in: EMP_VISIBLE } })
      .sort({ createdAt: -1 }).select('-hr_checks -history -trigger_key -recommended_by_name -admin_remark -approved_by_name').lean();
    const cfg = await getPipConfig();
    const rules = {
      trigger_below_pct: cfg.trigger_below_pct, trigger_consecutive_months: cfg.trigger_consecutive_months,
      critical_below_pct: cfg.critical_below_pct, duration_days: cfg.duration_days,
      review_days: cfg.review_days, target_pct: cfg.target_pct, extension_days: cfg.extension_days,
    };
    res.json({ success: true, data: list.map((p) => ({ ...p, review_days: cfg.review_days })), rules });
  } catch (e) { fail(res, 500, e.message); }
});

async function ownPip(req, res) {
  if (!isId(req.user?.id) || !isId(req.params.id)) { fail(res, 400, 'Invalid request'); return null; }
  const pip = await Pip.findOne({ _id: req.params.id, employee_id: req.user.id, status: { $in: ['active', 'extended'] } });
  if (!pip) { fail(res, 404, 'No active PIP found'); return null; }
  return pip;
}

router.post('/my/:id/acknowledge', auth, async (req, res) => {
  try {
    const pip = await ownPip(req, res); if (!pip) return;
    if (!pip.employee_acknowledged_at) {
      pip.employee_acknowledged_at = new Date();
      addHistory(pip, req, 'employee_acknowledged');
      await pip.save();
    }
    res.json({ success: true, data: { employee_acknowledged_at: pip.employee_acknowledged_at } });
  } catch (e) { fail(res, 500, e.message); }
});

router.post('/my/:id/explanation', auth, async (req, res) => {
  try {
    const pip = await ownPip(req, res); if (!pip) return;
    const t = text(req.body?.explanation);
    if (t.length < 3) return fail(res, 400, 'Please write your explanation');
    pip.employee_explanation = t;
    addHistory(pip, req, 'employee_explanation');
    await pip.save();
    res.json({ success: true, data: { employee_explanation: pip.employee_explanation } });
  } catch (e) { fail(res, 500, e.message); }
});

// Employee: confirms that they have read one review ("I have read this review"). HR can see this.
router.post('/my/:id/reviews/:reviewId/confirm', auth, async (req, res) => {
  try {
    if (!isId(req.user?.id) || !isId(req.params.id) || !isId(req.params.reviewId)) return fail(res, 400, 'Invalid request');
    const pip = await Pip.findOne({ _id: req.params.id, employee_id: req.user.id, status: { $in: EMP_VISIBLE } });
    if (!pip) return fail(res, 404, 'No PIP found');
    const review = pip.reviews.id(req.params.reviewId);
    if (!review) return fail(res, 404, 'Review not found');
    if (!review.employee_confirmed_at) {
      review.employee_confirmed_at = new Date();
      addHistory(pip, req, 'review_confirmed', `Day ${review.day}`);
      await pip.save();
    }
    res.json({ success: true, data: { employee_confirmed_at: review.employee_confirmed_at } });
  } catch (e) { fail(res, 500, e.message); }
});


/* ───────────── one PIP (HR / Admin) ───────────── */
router.get('/:id', auth, hrOnly, async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, 'Invalid id');
    const pip = await Pip.findById(req.params.id).lean();
    if (!pip) return fail(res, 404, 'PIP not found');
    const monthly = await recentMonthlyScores(pip.employee_id, 6);
    res.json({ success: true, data: { ...pip, monthly_scores: monthly } });
  } catch (e) { fail(res, 500, e.message); }
});

// HR: verified the alert, recommends a PIP. Goes to Admin for approval.
router.post('/:id/recommend', auth, hrOnly, async (req, res) => {
  try {
    const pip = await loadPip(req, res, ['alert']); if (!pip) return;
    const c = req.body?.hr_checks || {};
    if (!c.target_fair || !c.leave_checked || !c.system_issue_checked) {
      return fail(res, 400, 'Please confirm all 3 checks: target fairness, leave, system issues');
    }
    const root = text(req.body?.root_cause);
    if (root.length < 3) return fail(res, 400, 'Root cause is required');
    pip.hr_checks = { target_fair: true, leave_checked: true, system_issue_checked: true, notes: text(c.notes, 1000) };
    pip.root_cause = root;
    pip.training = (Array.isArray(req.body?.training) ? req.body.training : [])
      .map(t => text(typeof t === 'string' ? t : t?.title, 200)).filter(Boolean).slice(0, 10).map(title => ({ title }));
    pip.status = 'pending_admin';
    pip.recommended_by_name = actorName(req);
    pip.recommended_at = new Date();
    pip.admin_remark = '';
    addHistory(pip, req, 'recommended', root);
    await pip.save();
    await createNotification({
      recipient_id: 'admin_001', recipient_role: 'admin', type: 'general',
      title: 'PIP approval needed',
      message: `HR recommended a PIP for ${pip.employee_name} (${pip.pip_ref}). Please review.`, link: '/admin/pip', dedupeUnread: true,
    });
    res.json({ success: true, data: pip });
  } catch (e) { fail(res, 500, e.message); }
});

// HR: not needed after checking (e.g. long leave). Needs a reason.
router.post('/:id/dismiss', auth, hrOnly, async (req, res) => {
  try {
    const pip = await loadPip(req, res, ['alert', 'pending_admin']); if (!pip) return;
    const reason = text(req.body?.reason, 500);
    if (reason.length < 3) return fail(res, 400, 'Reason is required');
    pip.status = 'dismissed';
    pip.dismissed_reason = reason; pip.dismissed_by_name = actorName(req); pip.dismissed_at = new Date();
    addHistory(pip, req, 'dismissed', reason);
    await pip.save();
    res.json({ success: true, data: pip });
  } catch (e) { fail(res, 500, e.message); }
});

// Admin: approves. The 30 days start now.
router.post('/:id/approve', auth, adminOnly, async (req, res) => {
  try {
    const pip = await loadPip(req, res, ['pending_admin']); if (!pip) return;
    const cfg = await getPipConfig();
    const open = await Pip.exists({ employee_id: pip.employee_id, status: { $in: ['active', 'extended'] }, _id: { $ne: pip._id } });
    if (open) return fail(res, 400, 'This employee already has an active PIP');
    const start = new Date();
    pip.status = 'active';
    pip.start_date = start;
    pip.end_date = new Date(start.getTime() + cfg.duration_days * DAY);
    pip.target_pct = pip.target_pct || cfg.target_pct;
    pip.approved_by_name = actorName(req);
    pip.approved_at = start;
    pip.admin_remark = text(req.body?.remark, 500);
    addHistory(pip, req, 'approved', pip.admin_remark);
    await pip.save();
    await tellEmployee(pip, 'Performance Improvement Plan started',
      `A ${cfg.duration_days}-day improvement plan has started (target ${pip.target_pct}%). It is a support plan, not a punishment. Your manager and HR will help you.`);
    res.json({ success: true, data: pip });
  } catch (e) { fail(res, 500, e.message); }
});

// Admin: checks the alert personally and starts the PIP at once (no separate HR recommendation needed).
router.post('/:id/approve-direct', auth, adminOnly, async (req, res) => {
  try {
    const pip = await loadPip(req, res, ['alert']); if (!pip) return;
    const c = req.body?.hr_checks || {};
    if (!c.target_fair || !c.leave_checked || !c.system_issue_checked) {
      return fail(res, 400, 'Please confirm all 3 checks: target fairness, leave, system issues');
    }
    const root = text(req.body?.root_cause);
    if (root.length < 3) return fail(res, 400, 'Root cause is required');
    const open = await Pip.exists({ employee_id: pip.employee_id, status: { $in: ['active', 'extended'] }, _id: { $ne: pip._id } });
    if (open) return fail(res, 400, 'This employee already has an active PIP');

    const cfg = await getPipConfig();
    const start = new Date();
    pip.hr_checks = { target_fair: true, leave_checked: true, system_issue_checked: true, notes: text(c.notes, 1000) };
    pip.root_cause = root;
    pip.training = (Array.isArray(req.body?.training) ? req.body.training : [])
      .map(t => text(typeof t === 'string' ? t : t?.title, 200)).filter(Boolean).slice(0, 10).map(title => ({ title }));
    pip.recommended_by_name = actorName(req);
    pip.recommended_at = start;
    pip.status = 'active';
    pip.start_date = start;
    pip.end_date = new Date(start.getTime() + cfg.duration_days * DAY);
    pip.target_pct = pip.target_pct || cfg.target_pct;
    pip.approved_by_name = actorName(req);
    pip.approved_at = start;
    pip.admin_remark = text(req.body?.remark, 500);
    addHistory(pip, req, 'approved_directly', root);
    await pip.save();
    await tellEmployee(pip, 'Performance Improvement Plan started',
      `A ${cfg.duration_days}-day improvement plan has started (target ${pip.target_pct}%). It is a support plan, not a punishment. Your manager and HR will help you.`);
    res.json({ success: true, data: pip });
  } catch (e) { fail(res, 500, e.message); }
});


// Admin: sends it back to HR with a remark (HR can re-check or dismiss).
router.post('/:id/return', auth, adminOnly, async (req, res) => {
  try {
    const pip = await loadPip(req, res, ['pending_admin']); if (!pip) return;
    const remark = text(req.body?.remark, 500);
    if (remark.length < 3) return fail(res, 400, 'Remark is required');
    pip.status = 'alert';
    pip.admin_remark = remark;
    addHistory(pip, req, 'returned_to_hr', remark);
    await pip.save();
    res.json({ success: true, data: pip });
  } catch (e) { fail(res, 500, e.message); }
});

// HR: adds a review (Day 7 / 14 / 21 / 30 or any time).
router.post('/:id/review', auth, hrOnly, async (req, res) => {
  try {
    const pip = await loadPip(req, res, ['active', 'extended']); if (!pip) return;
    const score = Number(req.body?.score);
    if (!Number.isFinite(score) || score < 0 || score > 100) return fail(res, 400, 'Score must be between 0 and 100');
    let reviewDate = new Date();
    if (req.body?.date) {
      const picked = parseDateOnly(req.body.date);
      if (!picked) return fail(res, 400, 'Review date is not valid');
      const total = Math.round((startOfDay(pip.end_date) - startOfDay(pip.start_date)) / DAY);
      const pickedDay = dayOf(picked, pip.start_date);
      if (pickedDay < 1 || pickedDay > total) return fail(res, 400, `Review date must be within the PIP period (Day 1 to Day ${total})`);
      reviewDate = picked;
    }
    const day = Number.isFinite(Number(req.body?.day)) && Number(req.body.day) > 0
      ? Number(req.body.day) : Math.max(1, dayOf(reviewDate, pip.start_date));
    pip.reviews.push({
      day, score, date: reviewDate, manager_feedback: text(req.body?.manager_feedback), hr_comment: text(req.body?.hr_comment),
      reviewed_by_name: actorName(req),
    });
    pip.reviews.sort((a, b) => new Date(a.date) - new Date(b.date));   // keep reviews in date order
    addHistory(pip, req, 'review_added', `Day ${day}: ${score}%`);
    await pip.save();
    await tellEmployee(pip, 'PIP review added', `Your Day ${day} review is recorded (${score}%). Please check your PIP page.`);
    res.json({ success: true, data: pip });
  } catch (e) { fail(res, 500, e.message); }
});

// HR: final result. successful / unsuccessful end the PIP, extend gives more days.
// "unsuccessful" only records the result. Any further action is decided by HR and management outside this system.
router.post('/:id/close', auth, hrOnly, async (req, res) => {
  try {
    const pip = await loadPip(req, res, ['active', 'extended']); if (!pip) return;
    const result = String(req.body?.result || '');
    const remark = text(req.body?.remark, 1000);
    if (!['successful', 'extend', 'unsuccessful'].includes(result)) return fail(res, 400, 'Result must be successful, extend or unsuccessful');
    if (remark.length < 3) return fail(res, 400, 'Final remark is required');

    const last = pip.reviews.length ? pip.reviews[pip.reviews.length - 1].score : undefined;
    const finalScore = Number.isFinite(Number(req.body?.final_score)) ? Number(req.body.final_score) : last;

    if (result === 'extend') {
      const cfg = await getPipConfig();
      const days = Number(req.body?.extend_days);
      if (!cfg.extension_days.includes(days)) return fail(res, 400, `Extension must be one of: ${cfg.extension_days.join(', ')} days`);
      pip.status = 'extended';
      pip.end_date = new Date(new Date(pip.end_date).getTime() + days * DAY);
      pip.extension_count += 1;
      addHistory(pip, req, 'extended', `+${days} days. ${remark}`);
      await pip.save();
      await tellEmployee(pip, 'PIP extended', `Your improvement plan is extended by ${days} days. You are making progress, keep going.`);
      return res.json({ success: true, data: pip });
    }

    pip.status = result;
    pip.outcome = { result, remark, final_score: finalScore, decided_by_name: actorName(req), decided_at: new Date() };
    addHistory(pip, req, `closed_${result}`, remark);
    await pip.save();
    await tellEmployee(pip,
      result === 'successful' ? 'PIP completed successfully' : 'PIP review completed',
      result === 'successful' ? 'Congratulations! You have completed your improvement plan.'
        : 'Your improvement plan has ended. HR will talk to you about the next steps.');
    res.json({ success: true, data: pip });
  } catch (e) { fail(res, 500, e.message); }
});

module.exports = router;