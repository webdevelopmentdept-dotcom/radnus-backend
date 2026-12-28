// helpers/pipEvaluator.js
// Finds employees whose monthly KPI is low enough to need a PIP alert.
// Monthly score = PerformanceReview.final_score (several reviews in one month are averaged).
// It only creates ALERTS. Nothing becomes a PIP until HR recommends it and Admin approves it.
const PerformanceReview = require('../models/PerformanceReview');
const Employee = require('../models/Employee');
const Pip = require('../models/Pip');
const PipConfig = require('../models/PipConfig');
const { periodToAbs } = require('./kpiCycleLogic');
const { createNotification } = require('./notificationHelper');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const absToLabel = (abs) => `${MONTHS[abs % 12]} ${Math.floor(abs / 12)}`;
const round1 = (n) => Math.round(n * 10) / 10;
const OPEN_STATUSES = ['alert', 'pending_admin', 'active', 'extended'];

async function getPipConfig() {
  let cfg = await PipConfig.findOne({ key: 'main' }).lean();
  if (!cfg) cfg = await PipConfig.findOneAndUpdate(
    { key: 'main' }, { $setOnInsert: { key: 'main' } }, { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return cfg;
}

// monthly = [{ abs, period, score }] oldest first. Pure function (easy to test).
function detectTrigger(monthly, cfg, nowAbs) {
  if (!monthly.length) return null;
  const latest = monthly[monthly.length - 1];
  if (nowAbs - latest.abs >= cfg.lookback_months) return null;      // too old, ignore

  if (latest.score < cfg.critical_below_pct) {
    return {
      type: 'critical', months: [latest],
      reason: `${absToLabel(latest.abs)} KPI ${latest.score}% is below ${cfg.critical_below_pct}%`
    };
  }
  const streak = [];
  for (let i = monthly.length - 1; i >= 0; i--) {
    const m = monthly[i];
    if (m.score >= cfg.trigger_below_pct) break;
    if (streak.length && streak[0].abs - m.abs !== 1) break;        // months must follow each other
    streak.unshift(m);
  }
  if (streak.length >= cfg.trigger_consecutive_months) {
    return {
      type: 'consecutive_low', months: streak,
      reason: `KPI below ${cfg.trigger_below_pct}% for ${streak.length} months in a row (${streak.map(m => `${absToLabel(m.abs)} ${m.score}%`).join(', ')})`
    };
  }
  return null;
}

async function monthlyScoresByEmployee(employeeIds) {
  const match = { status: { $ne: 'draft' }, final_score: { $type: 'number' } };
  if (employeeIds) match.employee_id = { $in: employeeIds };
  const rows = await PerformanceReview.aggregate([
    { $match: match },
    { $group: { _id: { e: '$employee_id', p: '$period' }, score: { $avg: '$final_score' } } },
  ]);
  const map = new Map();
  for (const r of rows) {
    const abs = periodToAbs(r._id.p);
    if (abs === null) continue;                                      // quarterly / annual periods are ignored
    const key = String(r._id.e);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({ abs, period: r._id.p, score: round1(r.score) });
  }
  for (const list of map.values()) list.sort((a, b) => a.abs - b.abs);
  return map;
}

async function nextPipRef() {
  const year = new Date().getFullYear();
  const n = await Pip.countDocuments({ pip_ref: new RegExp(`^PIP-${year}-`) });
  return `PIP-${year}-${String(n + 1).padStart(4, '0')}`;
}

async function runEvaluation() {
  const cfg = await getPipConfig();
  if (!cfg.enabled) return { created: 0, skipped: 'disabled' };

  const employees = await Employee.find({ status: 'active', accessDeactivated: { $ne: true }, exitType: null })
    .select('name employeeId department designation').lean();
  const scores = await monthlyScoresByEmployee(employees.map(e => e._id));
  const open = new Set((await Pip.find({ status: { $in: OPEN_STATUSES } }).select('employee_id').lean()).map(p => String(p.employee_id)));

  const now = new Date();
  const nowAbs = now.getFullYear() * 12 + now.getMonth();
  let created = 0;

  for (const emp of employees) {
    const id = String(emp._id);
    if (open.has(id)) continue;
    const hit = detectTrigger(scores.get(id) || [], cfg, nowAbs);
    if (!hit) continue;

    const latest = hit.months[hit.months.length - 1];
    const trigger_key = `${id}:${latest.abs}`;
    if (await Pip.exists({ trigger_key })) continue;                 // already alerted (even if dismissed)

    try {
      await Pip.create({
        pip_ref: await nextPipRef(),
        employee_id: emp._id, employee_name: emp.name || '', employee_code: emp.employeeId || '',
        department: emp.department || '', designation: emp.designation || '',
        trigger_type: hit.type, trigger_key, trigger_reason: hit.reason,
        trigger_months: hit.months.map(m => ({ period: m.period, score: m.score })),
        initial_score: latest.score, target_pct: cfg.target_pct, status: 'alert',
        history: [{ by: 'System', role: 'system', action: 'alert_created', note: hit.reason }],
      });
      created++;
    } catch (e) {
      if (e.code !== 11000) console.error('PIP alert create failed:', e.message);   // 11000 = duplicate, safe to skip
    }
  }

  if (created > 0) {
    await createNotification({
      recipient_id: 'hr_admin_001', recipient_role: 'hr', type: 'general',
      title: 'PIP alerts to review',
      message: `${created} employee${created > 1 ? 's' : ''} may need a Performance Improvement Plan. Please verify.`,
      link: '/hr/dashboard/performance/pip', dedupeUnread: true,
    });
  }
  return { created, checked: employees.length };
}

// Last N monthly scores of one employee (for the PIP detail screen)
async function recentMonthlyScores(employeeId, count = 6) {
  const map = await monthlyScoresByEmployee([employeeId]);
  return (map.get(String(employeeId)) || []).slice(-count).map(m => ({ period: m.period, score: m.score }));
}

module.exports = { getPipConfig, detectTrigger, runEvaluation, recentMonthlyScores, OPEN_STATUSES };