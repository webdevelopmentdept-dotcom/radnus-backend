// helpers/achieversEngine.js
// Calculation + refresh logic for the Achievers' Club.
// Annual KPI and Consistency come from the monthly performance reviews (final_score). HR / MIS enters the other 4 scores.
// Every score is capped at 100. Nothing here changes reviews, employees or PIPs. It only reads them.
const PerformanceReview = require('../models/PerformanceReview');
const Employee = require('../models/Employee');
const Pip = require('../models/Pip');
const AchieversConfig = require('../models/AchieversConfig');
const AchieversAssessment = require('../models/AchieversAssessment');
const { periodToAbs } = require('./kpiCycleLogic');
const { createNotification } = require('./notificationHelper');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FROZEN = ['pending_admin', 'approved', 'declined'];
const r2 = (n) => Math.round(n * 100) / 100;
const clamp100 = (n) => Math.max(0, Math.min(100, Number(n)));
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const MANUAL = ['quality', 'compliance', 'skill', 'team'];

async function getConfig() {
  let cfg = await AchieversConfig.findOne({ key: 'main' }).lean();
  if (!cfg) cfg = await AchieversConfig.findOneAndUpdate(
    { key: 'main' }, { $setOnInsert: { key: 'main' } }, { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return cfg;
}

// highest level whose minimum the score reaches (null = below the lowest level)
function levelFor(score, levels) {
  if (score === null || score === undefined || !Number.isFinite(Number(score))) return null;
  const list = (levels || []).slice().sort((a, b) => b.min - a.min);
  return list.find((l) => Number(score) >= l.min) || null;
}

// largest streak title whose years <= streak
function titleFor(streak, titles) {
  const list = (titles || []).slice().sort((a, b) => b.years - a.years);
  const hit = list.find((t) => streak >= t.years);
  return hit ? hit.label : '';
}

// Pure function: no database. monthly = [{ period, score }]
function calculate({ monthly, excluded = [], inputs = {}, checks = {}, activePip = false, cfg, monthsLeft = 0, yearOpen = false }) {
  const exSet = new Set(excluded.map((e) => e.period));
  const eligible = monthly.filter((m) => !exSet.has(m.period));
  const n = eligible.length;
  const scores = eligible.map((m) => clamp100(m.score));
  const sum = scores.reduce((s, x) => s + x, 0);
  const annual = n ? r2(sum / n) : 0;
  const months90 = scores.filter((s) => s >= cfg.month_kpi_pct).length;
  const consistency = n ? r2((months90 / n) * 100) : 0;
  const required90 = Math.ceil((n * cfg.consistent_months_pct) / 100 - 1e-9);

  const auto = {
    months_ok: n >= cfg.min_months,
    avg_ok: n > 0 && annual >= cfg.min_avg_kpi,
    consistency_ok: n > 0 && months90 >= required90,
    pip_ok: !activePip,
  };
  const autoEligible = auto.months_ok && auto.avg_ok && auto.consistency_ok && auto.pip_ok;

  // weighted score
  const comp = { annual_kpi: n ? annual : null, consistency: n ? consistency : null };
  MANUAL.forEach((k) => { comp[k] = num(inputs[k]); });
  let partial = 0;
  Object.keys(cfg.weights).forEach((k) => { if (comp[k] !== null && comp[k] !== undefined) partial += (cfg.weights[k] * clamp100(comp[k])) / 100; });
  const missing = MANUAL.filter((k) => comp[k] === null);
  const weighted = n && missing.length === 0 ? r2(partial) : null;
  const level = levelFor(weighted, cfg.levels);

  const hrOk = !!(checks.quality_ok && checks.policy_ok && checks.training_ok);
  const memberEligible = !!(!yearOpen && autoEligible && hrOk && weighted !== null && level && level.member);

  const blockers = [];
  if (yearOpen) blockers.push('Assessment year is not over yet');
  if (!auto.months_ok) blockers.push(`Only ${n} eligible month${n === 1 ? '' : 's'} (need ${cfg.min_months})`);
  if (n > 0 && !auto.avg_ok) blockers.push(`Annual KPI ${annual}% (need ${cfg.min_avg_kpi}%)`);
  if (n > 0 && !auto.consistency_ok) blockers.push(`${cfg.month_kpi_pct}%+ KPI in ${months90} of ${n} months (need ${required90})`);
  if (!auto.pip_ok) blockers.push('An active PIP is running');
  if (missing.length) blockers.push(`Scores pending from HR: ${missing.join(', ')}`);
  if (!hrOk) blockers.push('HR checks pending (quality, policy, training)');
  if (weighted !== null && (!level || !level.member)) blockers.push(`Weighted score ${weighted}% is below the first membership level`);

  // remaining target (only while months of the year are still to be assessed)
  let remaining = { months_left: monthsLeft, needed_avg: null, needed_90_months: 0, reachable: true };
  if (monthsLeft > 0) {
    const total = n + monthsLeft;
    const need = r2((cfg.min_avg_kpi * total - sum) / monthsLeft);
    const need90 = Math.max(0, Math.ceil((total * cfg.consistent_months_pct) / 100 - 1e-9) - months90);
    remaining = {
      months_left: monthsLeft,
      needed_avg: need <= 0 ? 0 : need > 100 ? null : need,
      needed_90_months: need90,
      reachable: need <= 100 && need90 <= monthsLeft,
    };
  }

  return {
    eligible_months: n, annual_kpi: annual, months_90: months90, required_90_months: required90, consistency,
    auto_checks: auto, auto_eligible: autoEligible, partial_score: r2(partial), weighted_score: weighted,
    level_key: level ? level.key : '', level_label: level ? level.label : '',
    member_eligible: memberEligible, blockers, remaining,
  };
}

async function monthlyByEmployee(year, employeeIds) {
  const match = { status: { $ne: 'draft' }, final_score: { $type: 'number' }, period: { $regex: String(year) } };
  if (employeeIds) match.employee_id = { $in: employeeIds };
  const rows = await PerformanceReview.aggregate([
    { $match: match },
    { $group: { _id: { e: '$employee_id', p: '$period' }, score: { $avg: '$final_score' } } },
  ]);
  const map = new Map();
  rows.forEach((r) => {
    const abs = periodToAbs(r._id.p);
    if (abs === null || Math.floor(abs / 12) !== year) return;          // other years / quarterly periods are ignored
    const key = String(r._id.e);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({ abs, period: r._id.p, score: r2(r.score) });
  });
  map.forEach((list) => list.sort((a, b) => a.abs - b.abs));
  return map;
}

// Recalculates the numbers of one year. Entries that are waiting for / already past approval are left alone.
async function refreshYear(year, onlyEmployeeId) {
  const cfg = await getConfig();
  const empQuery = { status: 'active', accessDeactivated: { $ne: true }, exitType: null };
  if (onlyEmployeeId) empQuery._id = onlyEmployeeId;
  const employees = await Employee.find(empQuery).select('name employeeId department designation').lean();
  const ids = employees.map((e) => e._id);
  const monthlyMap = await monthlyByEmployee(year, ids);
  const pipSet = new Set((await Pip.find({ employee_id: { $in: ids }, status: { $in: ['active', 'extended'] } }).select('employee_id').lean()).map((p) => String(p.employee_id)));
  const existing = new Map((await AchieversAssessment.find({ year, employee_id: { $in: ids } }).lean()).map((a) => [String(a.employee_id), a]));

  const nowYear = new Date().getFullYear();
  let updated = 0; let milestones = 0;
  for (const emp of employees) {
    const id = String(emp._id);
    const monthly = monthlyMap.get(id) || [];
    const rec = existing.get(id);
    if (!monthly.length && !rec) continue;
    if (rec && FROZEN.includes(rec.status)) continue;

    const lastMonth = monthly.length ? monthly[monthly.length - 1].abs % 12 : new Date().getMonth() - 1;
    const monthsLeft = year > nowYear ? 12 : year === nowYear ? 11 - lastMonth : 0;
    const excluded = rec?.excluded_months || [];
    const calc = calculate({
      monthly, excluded, monthsLeft, cfg, yearOpen: year > nowYear || (year === nowYear && !monthly.some((m) => m.abs % 12 === 11)), activePip: pipSet.has(id),
      inputs: { quality: rec?.quality, compliance: rec?.compliance, skill: rec?.skill, team: rec?.team },
      checks: rec?.checks || {},
    });
    const exSet = new Set(excluded.map((e) => e.period));
    const set = {
      employee_name: emp.name || '', employee_code: emp.employeeId || '', department: emp.department || '', designation: emp.designation || '',
      monthly: monthly.map((m) => ({ period: m.period, score: m.score, excluded: exSet.has(m.period) })),
      ...calc,
    };
    const doc = await AchieversAssessment.findOneAndUpdate(
      { employee_id: emp._id, year },
      { $set: set, $setOnInsert: { status: 'tracking', history: [{ by: 'System', role: 'system', action: 'tracking_started', note: `${year} assessment started` }] } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    updated++;
    if (calc.auto_eligible && !doc.milestone_notified) {
      await AchieversAssessment.updateOne({ _id: doc._id }, { $set: { milestone_notified: true } });
      await createNotification({
        recipient_id: id, recipient_role: 'employee', type: 'general', title: "Achievers' Club milestone reached",
        message: `You meet the KPI criteria for the ${year} Achievers' Club (annual KPI ${calc.annual_kpi}%, consistency ${calc.consistency}%). HR will verify and the MD will approve.`,
        link: '/employee/achievers',
      });
      milestones++;
    }
  }
  return { year, updated, milestones };
}

// how many years in a row (before `year`) this employee was approved
async function streakBefore(employeeId, year) {
  const rows = await AchieversAssessment.find({ employee_id: employeeId, status: 'approved', year: { $lt: year } }).select('year').lean();
  const have = new Set(rows.map((r) => r.year));
  let streak = 0;
  while (have.has(year - 1 - streak)) streak++;
  return streak;
}

async function nextMemberId(year) {
  const n = await AchieversAssessment.countDocuments({ year, member_id: { $exists: true, $ne: null } });
  return `RAC-${year}-${String(n + 1).padStart(4, '0')}`;
}

module.exports = { getConfig, calculate, levelFor, titleFor, refreshYear, streakBefore, nextMemberId, MANUAL, FROZEN };