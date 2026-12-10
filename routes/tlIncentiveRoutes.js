// routes/tlIncentiveRoutes.js  ->  mounted at /api/tl-incentive
const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const hrOnly = require('../middleware/hrOnly');
const KpiLeaderMapping = require('../models/KpiLeaderMapping');
const Employee = require('../models/Employee');
const TlIncentiveConfig = require('../models/TlIncentiveConfig');
const TlIncentiveResult = require('../models/TlIncentiveResult');
const TlIncentiveClose = require('../models/TlIncentiveClose');
const { evaluatePeriod, getScores, openPeriods } = require('../helpers/tlIncentiveEvaluator');
const { isPeriodOpen, currentPeriod, parsePeriod } = require('../helpers/kpiPeriodRules');
const { periodToAbs } = require('../helpers/kpiCycleLogic');
const { createNotification } = require('../helpers/notificationHelper');

// Same access rule as Loan Incentive payouts: HR / Admin, or the ONE Accounts employee
// who has been given "canApproveLoanIncentive" on the payouts page.
const canAccess = async (req, res, next) => {
  if (req.user?.role === 'admin' || req.user?.role === 'hr') return next();
  try {
    const emp = await Employee.findById(req.user?.id).select('name canApproveLoanIncentive');
    if (emp?.canApproveLoanIncentive) { req.tlAccountsEmployee = emp; return next(); }
  } catch (e) { /* fall through */ }
  return res.status(403).json({ success: false, message: "You don't have access to incentive payouts" });
};
const isHrAdmin = (req) => req.user?.role === 'admin' || req.user?.role === 'hr';
const actorName = (req) =>
  req.actor?.name ||
  (req.user?.role === 'hr' ? 'HR' : req.user?.role === 'admin' ? 'Admin'
    : req.tlAccountsEmployee?.name || req.user?.name || 'Accounts');

const sid = (x) => String(x?._id || x);
const byPeriodDesc = (a, b) => (periodToAbs(b) || 0) - (periodToAbs(a) || 0);

async function allPeriods() {
  const [a, b] = await Promise.all([
    TlIncentiveResult.distinct('period'),
    TlIncentiveClose.distinct('period'),
  ]);
  return [...new Set([...openPeriods(), ...a, ...b])].sort(byPeriodDesc);
}

const rowOut = (r) => ({
  _id: r._id,
  member_id: sid(r.member_id),
  member_name: r.member_id?.name || '—',
  level: r.level,
  amount: r.amount,
  kpi_score: r.kpi_score,
  threshold: r.threshold,
  status: r.status,
  eligible_at: r.eligible_at,
});

/* ───────────── HR: config ───────────── */

router.get('/config', auth, hrOnly, async (req, res) => {
  try {
    res.json({ success: true, data: await TlIncentiveConfig.get() });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/config', auth, hrOnly, async (req, res) => {
  try {
    const threshold = Number(req.body.threshold);
    const senior = Number(req.body.senior_amount);
    const junior = Number(req.body.junior_amount);
    if (!(threshold > 0 && threshold <= 100)) {
      return res.status(400).json({ success: false, message: 'Threshold must be between 1 and 100' });
    }
    if (!(senior >= 0) || !(junior >= 0)) {
      return res.status(400).json({ success: false, message: 'Amounts must be 0 or more' });
    }
    const cfg = await TlIncentiveConfig.get();
    cfg.threshold = threshold;
    cfg.senior_amount = senior;
    cfg.junior_amount = junior;
    cfg.updated_by_name = req.actor?.name || '';
    await cfg.save();
    res.json({ success: true, data: cfg });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ───────────── HR: month summary ───────────── */

// GET /api/tl-incentive/summary?period=November 2026
router.get('/summary', auth, canAccess, async (req, res) => {
  try {
    const period = req.query.period || currentPeriod();
    if (!parsePeriod(period)) return res.status(400).json({ success: false, message: 'Invalid period' });

    await evaluatePeriod(period); // live refresh (no-op once the month is frozen)

    const [rows, closes, mappings] = await Promise.all([
      TlIncentiveResult.find({ period }).populate('member_id', 'name'),
      TlIncentiveClose.find({ period }),
      KpiLeaderMapping.find({ isActive: true }).populate('leader_id', 'name designation department'),
    ]);

    // leaders that have rows but no active team any more (team removed) must still show
    const leaderIds = new Set(mappings.filter((m) => m.leader_id).map((m) => sid(m.leader_id)));
    const orphanIds = [...new Set(rows.map((r) => sid(r.leader_id)))].filter((id) => !leaderIds.has(id));
    const orphans = orphanIds.length
      ? await Employee.find({ _id: { $in: orphanIds } }).select('name designation department')
      : [];

    const closeMap = new Map(closes.map((c) => [sid(c.leader_id), c]));
    const build = (leader, mapping) => {
      const lid = sid(leader);
      const mine = rows.filter((r) => sid(r.leader_id) === lid);
      const close = closeMap.get(lid);
      const marked = mapping ? (mapping.member_levels || []).length : 0;
      return {
        leader_id: lid,
        leader_name: leader.name,
        designation: leader.designation,
        department: leader.department,
        team_size: mapping ? mapping.member_ids.length : null,
        unmarked: mapping ? Math.max(0, mapping.member_ids.length - marked) : 0,
        members: mine.map(rowOut),
        total: mine.reduce((s, r) => s + r.amount, 0),
        // open -> (HR approves, month frozen) -> approved -> (HR / Accounts pays) -> paid
        state: close ? close.status || 'paid' : 'open',
        approved_at: close?.approved_at || null,
        approved_by_name: close?.approved_by_name || '',
        paid_at: close?.paid_at || null,
        paid_by_name: close?.paid_by_name || '',
      };
    };

        // one leader can have several teams -> merge them so the leader appears once
    const byLeader = new Map();
    mappings.filter((m) => m.leader_id).forEach((m) => {
      const k = sid(m.leader_id);
      const cur = byLeader.get(k);
      if (!cur) byLeader.set(k, { leader: m.leader_id, member_ids: [...m.member_ids], member_levels: [...(m.member_levels || [])] });
      else { cur.member_ids.push(...m.member_ids); cur.member_levels.push(...(m.member_levels || [])); }
    });

    let data = [
      ...[...byLeader.values()].map((g) => build(g.leader, g)),
      ...orphans.map((l) => build(l, null)),
    ].sort((a, b) => b.total - a.total || String(a.leader_name).localeCompare(b.leader_name));

    // Accounts team sees a leader only AFTER HR has approved (approved / paid). HR & Admin see everything.
    if (!isHrAdmin(req)) data = data.filter((d) => d.state !== 'open');

    res.json({
      success: true,
      period,
      open: isPeriodOpen(period), // false => grace over, numbers are frozen
      periods: await allPeriods(),
      totals: {
        leaders_earning: data.filter((d) => d.total > 0).length,
        amount: data.reduce((s, d) => s + d.total, 0),
        unpaid: data.filter((d) => d.state !== 'paid').reduce((s, d) => s + d.total, 0),
      },
      perms: { approve: isHrAdmin(req), pay: true },
      data,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/tl-incentive/approve  { leader_id, period }      (HR / Admin only)
// Locks the leader's month with whatever is eligible right now. Payment comes next.
router.post('/approve', auth, hrOnly, async (req, res) => {
  try {
    const { leader_id, period } = req.body;
    if (!leader_id || !parsePeriod(period)) {
      return res.status(400).json({ success: false, message: 'leader_id and a valid period are required' });
    }
    if (await TlIncentiveClose.findOne({ leader_id, period })) {
      return res.status(409).json({ success: false, message: 'This month is already approved for this leader' });
    }

    await evaluatePeriod(period); // make sure the numbers are current before approving

    const rows = await TlIncentiveResult.find({ leader_id, period, status: 'eligible' });
    if (!rows.length) {
      return res.status(400).json({ success: false, message: 'No eligible members to approve for this leader' });
    }
    const total = rows.reduce((s, r) => s + r.amount, 0);
    const by = actorName(req);

    // Close marker first: the unique index stops a double approval from two clicks
    try {
      await TlIncentiveClose.create({
        leader_id, period, total, member_count: rows.length,
        status: 'approved', approved_at: new Date(), approved_by_name: by,
      });
    } catch (e) {
      if (e.code === 11000) {
        return res.status(409).json({ success: false, message: 'This month is already approved for this leader' });
      }
      throw e;
    }
    await TlIncentiveResult.updateMany(
      { _id: { $in: rows.map((r) => r._id) } },
      { $set: { status: 'approved' } }
    );

    // tell the leader, and the Accounts employee who pays
    const leader = await Employee.findById(leader_id).select('name');
    createNotification({
      recipient_id: String(leader_id), recipient_role: 'employee', type: 'incentive_approved',
      title: 'Team Lead incentive approved',
      message: `₹${total} Team Lead incentive for ${period} is approved. Payment is next.`,
      link: '/employee/my-incentive',
    });
    const payer = await Employee.findOne({ canApproveLoanIncentive: true }).select('_id');
    if (payer) {
      createNotification({
        recipient_id: String(payer._id), recipient_role: 'employee', type: 'incentive_review',
        title: 'Team Lead incentive ready to pay',
        message: `${leader?.name || 'A team leader'} — ₹${total} for ${period} is approved and waiting for payment.`,
        link: '/employee/loan-incentive-payouts', dedupeUnread: true,
      });
    }

    res.json({ success: true, total, members: rows.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/tl-incentive/pay  { leader_id, period, paid_date? }   (HR / Admin / Accounts with access)
// Only an APPROVED month can be paid.
router.post('/pay', auth, canAccess, async (req, res) => {
  try {
    const { leader_id, period, paid_date } = req.body;
    if (!leader_id || !parsePeriod(period)) {
      return res.status(400).json({ success: false, message: 'leader_id and a valid period are required' });
    }
    const paidAt = paid_date ? new Date(paid_date) : new Date();
    if (isNaN(paidAt.getTime())) return res.status(400).json({ success: false, message: 'Invalid paid date' });
    const by = actorName(req);

    // atomic: only one request can move approved -> paid
    const close = await TlIncentiveClose.findOneAndUpdate(
      { leader_id, period, status: 'approved' },
      { $set: { status: 'paid', paid_at: paidAt, paid_by_name: by } },
      { new: true }
    );
    if (!close) {
      const any = await TlIncentiveClose.findOne({ leader_id, period });
      return res.status(any ? 409 : 400).json({
        success: false,
        message: any ? 'This month is already paid' : 'HR has not approved this month yet',
      });
    }
    await TlIncentiveResult.updateMany(
      { leader_id, period, status: 'approved' },
      { $set: { status: 'paid', paid_at: paidAt, paid_by_name: by } }
    );

    createNotification({
      recipient_id: String(leader_id), recipient_role: 'employee', type: 'incentive_paid',
      title: 'Team Lead incentive paid',
      message: `₹${close.total} Team Lead incentive for ${period} has been paid.`,
      link: '/employee/my-incentive',
    });

    res.json({ success: true, total: close.total, members: close.member_count });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ───────────── Leader: My Incentive ───────────── */

// GET /api/tl-incentive/my  -> all months of the logged-in team leader
router.get('/my', auth, async (req, res) => {
  try {
    const leaderId = req.user.id;
        // one leader can have several teams -> merge members & levels
    const maps = await KpiLeaderMapping.find({ leader_id: leaderId, isActive: true });
    const mapping = maps.length
      ? { member_ids: maps.flatMap((x) => x.member_ids), member_levels: maps.flatMap((x) => x.member_levels || []) }
      : null;
    const hasHistory = await TlIncentiveResult.exists({ leader_id: leaderId });
    if (!mapping && !hasHistory) return res.json({ success: true, isLeader: false });

    const cfg = await TlIncentiveConfig.get();
    const cur = currentPeriod();
    if (mapping) await evaluatePeriod(cur);

    const [rows, closes] = await Promise.all([
      TlIncentiveResult.find({ leader_id: leaderId }).populate('member_id', 'name'),
      TlIncentiveClose.find({ leader_id: leaderId }),
    ]);
    const closeMap = new Map(closes.map((c) => [c.period, c]));
    const periods = [...new Set([cur, ...rows.map((r) => r.period)])].sort(byPeriodDesc);

    // progress of marked members who are NOT eligible yet (current month only, while open)
    let progress = [];
    if (mapping && !closeMap.has(cur) && isPeriodOpen(cur)) {
      const eligible = new Set(rows.filter((r) => r.period === cur).map((r) => sid(r.member_id)));
      const waiting = (mapping.member_levels || []).filter(
        (ml) => !eligible.has(sid(ml.member_id)) && sid(ml.member_id) !== String(leaderId)
      );
      if (waiting.length) {
        const [scores, emps] = await Promise.all([
          getScores(waiting.map((w) => w.member_id), cur),
          Employee.find({ _id: { $in: waiting.map((w) => w.member_id) } }).select('name'),
        ]);
        const nameMap = new Map(emps.map((e) => [sid(e._id), e.name]));
        progress = waiting.map((w) => ({
          member_id: sid(w.member_id),
          member_name: nameMap.get(sid(w.member_id)) || '—',
          level: w.level,
          kpi_score: scores.get(sid(w.member_id)) ?? 0,
          amount: w.level === 'senior' ? cfg.senior_amount : cfg.junior_amount,
        }));
      }
    }

    res.json({
      success: true,
      isLeader: true,
      config: { threshold: cfg.threshold, senior_amount: cfg.senior_amount, junior_amount: cfg.junior_amount },
      current_period: cur,
      unmarked: mapping ? Math.max(0, mapping.member_ids.length - (mapping.member_levels || []).length) : 0,
      progress,
      months: periods.map((p) => {
        const mine = rows.filter((r) => r.period === p);
        const close = closeMap.get(p);
        return {
          period: p,
          open: isPeriodOpen(p),
          members: mine.map(rowOut),
          total: mine.reduce((s, r) => s + r.amount, 0),
          state: close ? close.status || 'paid' : 'open', // open | approved | paid
          paid: !!close && (close.status || 'paid') === 'paid',
          paid_at: close?.paid_at || null,
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;