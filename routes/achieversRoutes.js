// routes/achieversRoutes.js  Achievers' Club (separate module, not the tech/fitness/creativity clubs)
//
// Flow: System tracks KPI all year -> HR enters 4 scores + 3 checks -> HR recommends -> Admin (MD) approves
//       -> membership id, level and repeat-achiever title.
// This module only READS reviews / employees / PIPs. It never changes them.
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const AchieversAssessment = require('../models/AchieversAssessment');
const AchieversConfig = require('../models/AchieversConfig');
const Pip = require('../models/Pip');
const auth = require('../middleware/auth');
const hrOnly = require('../middleware/hrOnly');
const adminOnly = require('../middleware/adminOnly');
const { createNotification } = require('../helpers/notificationHelper');
const E = require('../helpers/achieversEngine');

const isId = (v) => mongoose.isValidObjectId(v);
const actorName = (req) => req.user?.name || req.user?.email || req.user?.role || 'User';
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const text = (v, max = 1000) => String(v ?? '').trim().slice(0, max);
const addHistory = (doc, req, action, note = '') => doc.history.push({ by: actorName(req), role: req.user?.role || '', action, note: text(note, 500) });
const yearOf = (req) => { const y = Number(req.query.year) || new Date().getFullYear(); return y >= 2020 && y <= 2100 ? y : null; };
const MONTH_RE = /^[A-Z][a-z]+ \d{4}$/;

async function load(req, res, allowed) {
  if (!isId(req.params.id)) { fail(res, 400, 'Invalid id'); return null; }
  const doc = await AchieversAssessment.findById(req.params.id);
  if (!doc) { fail(res, 404, 'Assessment not found'); return null; }
  if (allowed && !allowed.includes(doc.status)) { fail(res, 400, `This entry is "${doc.status}", action not allowed`); return null; }
  return doc;
}
async function reload(doc) { await E.refreshYear(doc.year, doc.employee_id); return AchieversAssessment.findById(doc._id); }

/* ───────────── rules ───────────── */
router.get('/config', auth, hrOnly, async (req, res) => {
  try { res.json({ success: true, data: await E.getConfig(), can_edit: req.user.role === 'admin' }); }
  catch (e) { fail(res, 500, e.message); }
});

router.put('/config', auth, adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const cur = await E.getConfig();
    const n = (v, min, max) => { const x = Number(v); return Number.isFinite(x) && x >= min && x <= max ? x : null; };
    const set = {};

    if (typeof b.enabled === 'boolean') set.enabled = b.enabled;
    for (const [k, min, max] of [['min_months', 1, 12], ['min_avg_kpi', 1, 100], ['month_kpi_pct', 1, 100], ['consistent_months_pct', 1, 100]]) {
      if (b[k] !== undefined) { const v = n(b[k], min, max); if (v === null) return fail(res, 400, `${k} must be between ${min} and ${max}`); set[k] = v; }
    }
    if (b.weights) {
      const w = {};
      for (const k of Object.keys(cur.weights)) {
        const v = n(b.weights[k], 0, 100);
        if (v === null) return fail(res, 400, `Weight "${k}" must be between 0 and 100`);
        w[k] = v;
      }
      if (Math.abs(Object.values(w).reduce((s, x) => s + x, 0) - 100) > 0.001) return fail(res, 400, 'Weights must add up to exactly 100');
      set.weights = w;
    }
    if (b.levels) {
      const keys = AchieversConfig.DEFAULT_LEVELS.map((l) => l.key);
      if (!Array.isArray(b.levels) || b.levels.length !== keys.length) return fail(res, 400, `Exactly ${keys.length} levels are required`);
      const levels = [];
      for (let i = 0; i < keys.length; i++) {
        const l = b.levels[i] || {};
        const label = text(l.label, 40); const min = n(l.min, 1, 100);
        if (l.key !== keys[i]) return fail(res, 400, 'Level order or keys cannot be changed');
        if (!label) return fail(res, 400, `Level ${i + 1}: label is required`);
        if (min === null) return fail(res, 400, `${label}: minimum must be between 1 and 100`);
        levels.push({ key: keys[i], label, min, member: AchieversConfig.DEFAULT_LEVELS[i].member });
      }
      for (let i = 1; i < levels.length; i++) if (levels[i].min <= levels[i - 1].min) return fail(res, 400, `${levels[i].label} must start higher than ${levels[i - 1].label}`);
      set.levels = levels;
    }
    if (b.streak_titles) {
      const t = b.streak_titles;
      if (!Array.isArray(t) || t.length !== AchieversConfig.DEFAULT_STREAKS.length) return fail(res, 400, 'Exactly 4 repeat-achiever titles are required');
      const out = t.map((x) => ({ years: Math.floor(Number(x?.years)), label: text(x?.label, 40) }));
      if (out.some((x, i) => !(x.years >= 1) || !x.label || (i > 0 && x.years <= out[i - 1].years))) return fail(res, 400, 'Titles need a label and years in increasing order');
      set.streak_titles = out;
    }
    if (!Object.keys(set).length) return fail(res, 400, 'Nothing to change');
    set.updated_by_name = actorName(req);
    const saved = await AchieversConfig.findOneAndUpdate({ key: 'main' }, { $set: set }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    res.json({ success: true, data: saved, can_edit: true });
  } catch (e) { fail(res, 500, e.message); }
});

/* ───────────── HR lists ───────────── */
router.post('/refresh', auth, hrOnly, async (req, res) => {
  try {
    const year = yearOf(req); if (!year) return fail(res, 400, 'Invalid year');
    res.json({ success: true, data: await E.refreshYear(year) });
  } catch (e) { fail(res, 500, e.message); }
});

router.get('/summary', auth, hrOnly, async (req, res) => {
  try {
    const year = yearOf(req); if (!year) return fail(res, 400, 'Invalid year');
    const rows = await AchieversAssessment.find({ year }).select('status auto_eligible member_eligible level_key').lean();
    const by = (f) => rows.reduce((m, r) => { const k = f(r); if (k) m[k] = (m[k] || 0) + 1; return m; }, {});
    res.json({ success: true, data: { year, total: rows.length, status: by((r) => r.status), level: by((r) => r.level_key),
      auto_eligible: rows.filter((r) => r.auto_eligible).length, member_ready: rows.filter((r) => r.member_eligible).length } });
  } catch (e) { fail(res, 500, e.message); }
});

router.get('/', auth, hrOnly, async (req, res) => {
  try {
    const year = yearOf(req); if (!year) return fail(res, 400, 'Invalid year');
    const q = { year };
    if (req.query.status) q.status = { $in: String(req.query.status).split(',') };
    if (req.query.department) q.department = String(req.query.department);
    const list = await AchieversAssessment.find(q).sort({ weighted_score: -1, annual_kpi: -1 }).select('-history -monthly').lean();
    res.json({ success: true, year, total: list.length, data: list });
  } catch (e) { fail(res, 500, e.message); }
});

/* ───────────── employee side ───────────── */
router.get('/my', auth, async (req, res) => {
  try {
    const year = yearOf(req); if (!year) return fail(res, 400, 'Invalid year');
    const cfg = await E.getConfig();
    const rules = { weights: cfg.weights, min_months: cfg.min_months, min_avg_kpi: cfg.min_avg_kpi, month_kpi_pct: cfg.month_kpi_pct,
      consistent_months_pct: cfg.consistent_months_pct, levels: cfg.levels, streak_titles: cfg.streak_titles };
    if (!isId(req.user?.id)) return res.json({ success: true, data: { year, assessment: null, memberships: [], rules } });

    await E.refreshYear(year, req.user.id);                  // keep the numbers fresh (entries past HR review stay frozen)
    const doc = await AchieversAssessment.findOne({ employee_id: req.user.id, year })
      .select('-history -checks.notes -recommended_by_name -approved_by_name -admin_remark -declined_reason -inputs_by_name -excluded_months.by -milestone_notified').lean();
    if (doc) {                                               // belt and braces: HR / Admin internals never reach the employee
      ['history', 'recommended_by_name', 'approved_by_name', 'admin_remark', 'declined_reason', 'inputs_by_name', 'milestone_notified'].forEach((k) => delete doc[k]);
      if (doc.checks) delete doc.checks.notes;
      (doc.excluded_months || []).forEach((x) => { delete x.by; });
    }
    const memberships = await AchieversAssessment.find({ employee_id: req.user.id, status: 'approved' }).sort({ year: -1 })
      .select('year member_id level_key level_label weighted_score streak_years streak_title approved_at valid_until').lean();
    res.json({ success: true, data: { year, assessment: doc, memberships, rules } });
  } catch (e) { fail(res, 500, e.message); }
});

/* ───────────── one entry (HR / Admin) ───────────── */
router.get('/:id', auth, hrOnly, async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, 'Invalid id');
    const doc = await AchieversAssessment.findById(req.params.id).lean();
    if (!doc) return fail(res, 404, 'Assessment not found');
    res.json({ success: true, data: doc });
  } catch (e) { fail(res, 500, e.message); }
});

// HR: enter the 4 scores (0-100) and the 3 checks. Blank = not entered yet.
router.post('/:id/inputs', auth, hrOnly, async (req, res) => {
  try {
    const doc = await load(req, res, ['tracking']); if (!doc) return;
    const b = req.body || {};
    for (const k of E.MANUAL) {
      if (b[k] === undefined) continue;
      if (b[k] === null || b[k] === '') { doc[k] = null; continue; }
      const v = Number(b[k]);
      if (!Number.isFinite(v) || v < 0 || v > 100) return fail(res, 400, `${k} must be between 0 and 100`);
      doc[k] = v;
    }
    if (b.checks) {
      doc.checks.quality_ok = !!b.checks.quality_ok;
      doc.checks.policy_ok = !!b.checks.policy_ok;
      doc.checks.training_ok = !!b.checks.training_ok;
      if (b.checks.notes !== undefined) doc.checks.notes = text(b.checks.notes);
    }
    doc.inputs_by_name = actorName(req); doc.inputs_at = new Date();
    addHistory(doc, req, 'inputs_saved', text(b.remark, 300));
    await doc.save();
    res.json({ success: true, data: await reload(doc) });
  } catch (e) { fail(res, 500, e.message); }
});

// HR: mark / unmark a month as not eligible (approved leave, legally protected absence...). Reason is required.
router.post('/:id/exclusions', auth, hrOnly, async (req, res) => {
  try {
    const doc = await load(req, res, ['tracking']); if (!doc) return;
    const period = text(req.body?.period, 40);
    if (!MONTH_RE.test(period) || !period.endsWith(String(doc.year))) return fail(res, 400, `Period must look like "March ${doc.year}"`);
    if (req.body?.remove) {
      doc.excluded_months = doc.excluded_months.filter((e) => e.period !== period);
      addHistory(doc, req, 'month_included_again', period);
    } else {
      const reason = text(req.body?.reason, 300);
      if (reason.length < 3) return fail(res, 400, 'Reason is required');
      if (!doc.monthly.some((m) => m.period === period)) return fail(res, 400, 'No reviewed month with that name');
      if (doc.excluded_months.some((e) => e.period === period)) return fail(res, 400, 'This month is already excluded');
      doc.excluded_months.push({ period, reason, by: actorName(req) });
      addHistory(doc, req, 'month_excluded', `${period}: ${reason}`);
    }
    await doc.save();
    res.json({ success: true, data: await reload(doc) });
  } catch (e) { fail(res, 500, e.message); }
});

// HR: everything verified, recommend to Admin (MD). Only when ALL rules are met.
router.post('/:id/recommend', auth, hrOnly, async (req, res) => {
  try {
    let doc = await load(req, res, ['tracking']); if (!doc) return;
    doc = await reload(doc);
    if (!doc.member_eligible) return res.status(400).json({ success: false, message: 'Not ready for recommendation', blockers: doc.blockers });
    doc.status = 'pending_admin';
    doc.recommended_by_name = actorName(req); doc.recommended_at = new Date(); doc.admin_remark = '';
    addHistory(doc, req, 'recommended', `${doc.level_label}, weighted ${doc.weighted_score}%`);
    await doc.save();
    await createNotification({ recipient_id: 'admin_001', recipient_role: 'admin', type: 'general', title: "Achievers' Club approval needed",
      message: `HR recommended ${doc.employee_name} for ${doc.level_label} (${doc.year}). Please review.`, link: '/admin/achievers', dedupeUnread: true });
    res.json({ success: true, data: doc });
  } catch (e) { fail(res, 500, e.message); }
});

// Admin (MD): sends it back to HR with a remark.
router.post('/:id/return', auth, adminOnly, async (req, res) => {
  try {
    const doc = await load(req, res, ['pending_admin']); if (!doc) return;
    const remark = text(req.body?.remark, 500);
    if (remark.length < 3) return fail(res, 400, 'Remark is required');
    doc.status = 'tracking'; doc.admin_remark = remark;
    addHistory(doc, req, 'returned_to_hr', remark);
    await doc.save();
    res.json({ success: true, data: await reload(doc) });
  } catch (e) { fail(res, 500, e.message); }
});

// Admin (MD): approves. Membership id, repeat-achiever streak and validity are set here.
router.post('/:id/approve', auth, adminOnly, async (req, res) => {
  try {
    const doc = await load(req, res, ['pending_admin']); if (!doc) return;
    if (doc.year >= new Date().getFullYear()) return fail(res, 400, `${doc.year} is not over yet`);
    if (await Pip.exists({ employee_id: doc.employee_id, status: { $in: ['active', 'extended'] } })) return fail(res, 400, 'An active PIP is running, send it back to HR');
    const cfg = await E.getConfig();
    const streak = (await E.streakBefore(doc.employee_id, doc.year)) + 1;
    const now = new Date();
    doc.status = 'approved';
    doc.approved_by_name = actorName(req); doc.approved_at = now; doc.admin_remark = text(req.body?.remark, 500);
    doc.streak_years = streak; doc.streak_title = E.titleFor(streak, cfg.streak_titles);
    doc.valid_until = new Date(Date.UTC(doc.year + 1, 11, 31, 18, 29, 59)); // 31 Dec 23:59 IST     // earned for the year, valid for the next one
    for (let tries = 0; tries < 3; tries++) {
      try { doc.member_id = await E.nextMemberId(doc.year); addHistory(doc, req, 'approved', `${doc.member_id} · ${doc.streak_title}`); await doc.save(); break; }
      catch (e) { if (e.code !== 11000 || tries === 2) throw e; doc.history.pop(); }
    }
    await createNotification({ recipient_id: String(doc.employee_id), recipient_role: 'employee', type: 'general', title: "Welcome to the Achievers' Club!",
      message: `Your ${doc.year} membership is approved: ${doc.level_label}${doc.streak_title ? ` · ${doc.streak_title}` : ''} (ID ${doc.member_id}).`, link: '/employee/achievers' });
    await createNotification({ recipient_id: 'hr_admin_001', recipient_role: 'hr', type: 'general', title: 'Annual membership approved',
      message: `${doc.employee_name} approved as ${doc.level_label} (${doc.member_id}).`, link: '/hr/dashboard/performance/achievers' });
    res.json({ success: true, data: doc });
  } catch (e) { fail(res, 500, e.message); }
});

// Admin (MD): final decision "not selected" (reason is kept for HR, not shown to the employee).
router.post('/:id/decline', auth, adminOnly, async (req, res) => {
  try {
    const doc = await load(req, res, ['pending_admin', 'tracking']); if (!doc) return;
    const reason = text(req.body?.reason, 500);
    if (reason.length < 3) return fail(res, 400, 'Reason is required');
    doc.status = 'declined'; doc.declined_reason = reason;
    addHistory(doc, req, 'declined', reason);
    await doc.save();
    res.json({ success: true, data: doc });
  } catch (e) { fail(res, 500, e.message); }
});

// Admin (MD): reopen a declined entry.
router.post('/:id/reopen', auth, adminOnly, async (req, res) => {
  try {
    const doc = await load(req, res, ['declined']); if (!doc) return;
    doc.status = 'tracking'; doc.declined_reason = '';
    addHistory(doc, req, 'reopened');
    await doc.save();
    res.json({ success: true, data: await reload(doc) });
  } catch (e) { fail(res, 500, e.message); }
});

module.exports = router;