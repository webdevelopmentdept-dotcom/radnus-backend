// helpers/tlIncentiveEvaluator.js
//
// Team Lead incentive engine.
//
//  • Score of a member for a month = the SAME "Running Totals -> Avg" shown on the HR
//    Daily Logs page:  avg over KPI items of  min(round(total / target * 100), 100)
//    (simple average, weights are NOT used - exactly like the screen).
//  • Member score >= threshold  ->  a TlIncentiveResult row (status "eligible") is created
//    for the member's leader, amount by Senior / Junior level (HR config).
//  • Live: score drops below threshold again -> the row is removed (until it is paid).
//  • A month stays "open" while KPI logging is open (month end + GRACE_DAYS from
//    kpiPeriodRules).  After that everything is frozen.
//  • HR paying a leader's month = TlIncentiveClose row -> that leader's month is closed.

const KpiLeaderMapping = require('../models/KpiLeaderMapping');
const KpiAssignment = require('../models/KpiAssignment');
const DailyLog = require('../models/DailyLog');
const Employee = require('../models/Employee');
const TlIncentiveConfig = require('../models/TlIncentiveConfig');
const TlIncentiveResult = require('../models/TlIncentiveResult');
const TlIncentiveClose = require('../models/TlIncentiveClose');
const { isPeriodOpen, currentPeriod, MONTHS, parsePeriod } = require('./kpiPeriodRules');

const sid = (x) => String(x?._id || x);

// Same formula as PerformanceReviews.jsx (Running Totals -> Avg)
const itemPct = (total, target) => {
  const t = Number(target) || 0;
  if (t <= 0) return total > 0 ? 100 : 0;
  return Math.min(Math.round((total / t) * 100), 100);
};

/**
 * @returns {Promise<Map<string, number>>} employeeId -> avg % (0 when no KPI / no logs)
 */
async function getScores(employeeIds, period) {
  const scores = new Map();
  employeeIds.forEach((id) => scores.set(String(id), 0));
  if (!employeeIds.length) return scores;

  const assignments = await KpiAssignment.find({
    employee_id: { $in: employeeIds },
    period,
    status: { $in: ['active', 'completed'] },
  })
    .populate('month_version_id', 'kpi_items')
    .populate('template_id', 'kpi_items')
    .sort({ createdAt: 1 });

  // latest assignment per employee
  const latest = new Map();
  assignments.forEach((a) => latest.set(String(a.employee_id), a));
  if (!latest.size) return scores;

  const asgIds = [...latest.values()].map((a) => a._id);
  const agg = await DailyLog.aggregate([
    { $match: { assignment_id: { $in: asgIds }, isDeleted: { $ne: true } } },
    { $group: { _id: { a: '$assignment_id', k: '$kpi_item_id' }, total: { $sum: '$value' } } },
  ]);
  const totalsByAsg = new Map();
  agg.forEach((r) => {
    const key = String(r._id.a);
    if (!totalsByAsg.has(key)) totalsByAsg.set(key, {});
    totalsByAsg.get(key)[r._id.k] = r.total;
  });

  latest.forEach((a, empId) => {
    const items = a.month_version_id?.kpi_items?.length
      ? a.month_version_id.kpi_items
      : a.template_id?.kpi_items || [];
    const totals = totalsByAsg.get(String(a._id)) || {};
    if (!items.length || !Object.keys(totals).length) return; // same as FE: no data -> 0
    const list = items.map((it) => itemPct(totals[String(it._id)] || 0, it.target));
    scores.set(empId, Math.round(list.reduce((s, p) => s + p, 0) / list.length));
  });
  return scores;
}

/**
 * Re-evaluate one month. Safe to call any time / many times (idempotent).
 * @param {string} period  "November 2026"
 * @param {{memberIds?: string[]}} [opts]  limit to some members (used after a daily-log change)
 */
async function evaluatePeriod(period, opts = {}) {
  if (!parsePeriod(period)) return { skipped: 'bad_period' };
  if (!isPeriodOpen(period)) return { skipped: 'locked' }; // grace over -> frozen

  const cfg = await TlIncentiveConfig.get();
  const only = opts.memberIds ? new Set(opts.memberIds.map(String)) : null;

  const closedLeaders = new Set(
    (await TlIncentiveClose.find({ period }).select('leader_id')).map((c) => sid(c.leader_id))
  );

  // 1) existing eligible rows: keep or drop depending on the live score
  const existing = await TlIncentiveResult.find({ period, status: 'eligible' });
  const existingMembers = new Set(existing.map((r) => sid(r.member_id)));

  // 2) new candidates from current teams (only marked Senior / Junior, active employees)
  const mappings = await KpiLeaderMapping.find({ isActive: true });
  const candidates = [];
  for (const m of mappings) {
    if (closedLeaders.has(sid(m.leader_id))) continue;
    const memberSet = new Set(m.member_ids.map(String));
    for (const ml of m.member_levels || []) {
      const mid = sid(ml.member_id);
      if (mid === sid(m.leader_id) || !memberSet.has(mid)) continue; // leader's own KPI never counts
      if (existingMembers.has(mid)) continue;
      candidates.push({ leader_id: m.leader_id, member_id: ml.member_id, level: ml.level });
    }
  }

  const activeEmp = new Set(
    (await Employee.find({
      _id: { $in: candidates.map((c) => c.member_id) },
      exitType: null,
      accessDeactivated: { $ne: true },
    }).select('_id')).map((e) => sid(e._id))
  );

  const toCheck = [
    ...existing.filter((r) => !closedLeaders.has(sid(r.leader_id)) && (!only || only.has(sid(r.member_id)))),
  ];
  const newCands = candidates.filter((c) => activeEmp.has(sid(c.member_id)) && (!only || only.has(sid(c.member_id))));

  const ids = [...toCheck.map((r) => r.member_id), ...newCands.map((c) => c.member_id)];
  const scores = await getScores(ids, period);

  let added = 0, removed = 0, updated = 0;

  for (const r of toCheck) {
    const sc = scores.get(sid(r.member_id)) ?? 0;
    if (sc < r.threshold) {
      await TlIncentiveResult.deleteOne({ _id: r._id, status: 'eligible' });
      removed++;
    } else if (sc !== r.kpi_score) {
      r.kpi_score = sc;
      await r.save();
      updated++;
    }
  }

  for (const c of newCands) {
    const sc = scores.get(sid(c.member_id)) ?? 0;
    if (sc < cfg.threshold) continue;
    try {
      await TlIncentiveResult.create({
        leader_id: c.leader_id,
        member_id: c.member_id,
        period,
        level: c.level,
        amount: c.level === 'senior' ? cfg.senior_amount : cfg.junior_amount,
        threshold: cfg.threshold,
        kpi_score: sc,
      });
      added++;
    } catch (e) {
      if (e.code !== 11000) throw e; // already created by a parallel run
    }
  }

  return { added, removed, updated };
}

// Periods that can still change: this month + last month (while its grace is open)
function openPeriods(now = new Date()) {
  const cur = currentPeriod(now);
  const prev = `${MONTHS[(now.getMonth() + 11) % 12]} ${now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear()}`;
  return [cur, prev].filter((p) => isPeriodOpen(p, now));
}

async function evaluateOpenPeriods(opts) {
  const out = {};
  for (const p of openPeriods()) out[p] = await evaluatePeriod(p, opts);
  return out;
}

// Fire-and-forget hook for daily-log changes (never breaks the log API)
function triggerForMember(employeeId, period) {
  evaluatePeriod(period, { memberIds: [String(employeeId)] }).catch((e) =>
    console.error('TL incentive trigger failed:', e.message)
  );
}

module.exports = { getScores, evaluatePeriod, evaluateOpenPeriods, openPeriods, triggerForMember };