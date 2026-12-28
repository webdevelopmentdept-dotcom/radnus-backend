// helpers/kpiClassification.js
// ONE place that decides which band (Outstanding, Excellent ...) a KPI score belongs to.
// The bands live in the database (KpiClassificationConfig) so HR can change them without code changes.
// Nothing here writes to old reviews. It only answers "which label for this score, right now?".
const KpiClassificationConfig = require('../models/KpiClassificationConfig');

// Used the very first time, and as a safety net if the database cannot be read.
const DEFAULT_LEVELS = [
  { key: 'outstanding',       label: 'Outstanding',          min: 100, color: '#047857', bg: '#d1fae5' },
  { key: 'excellent',         label: 'Excellent',            min: 90,  color: '#15803d', bg: '#dcfce7' },
  { key: 'good',              label: 'Good',                 min: 75,  color: '#1d4ed8', bg: '#dbeafe' },
  { key: 'needs_improvement', label: 'Needs Improvement',    min: 60,  color: '#b45309', bg: '#fef3c7' },
  { key: 'performance_alert', label: 'Performance Alert',    min: 40,  color: '#c2410c', bg: '#ffedd5' },
  { key: 'critical',          label: 'Critical Performance', min: 0,   color: '#b91c1c', bg: '#fee2e2' },
];

const clone = (levels) => levels.map(l => ({ ...l }));

// Pure function, no database. score >= min wins, highest min first. Anything lower falls in the last band.
function classifyWith(score, levels) {
  const list = (Array.isArray(levels) && levels.length ? levels : DEFAULT_LEVELS)
    .slice().sort((a, b) => b.min - a.min);
  const s = Number(score);
  if (Number.isFinite(s)) {
    for (const l of list) if (s >= l.min) return l;
  }
  return list[list.length - 1];
}

// Short memory cache so a page with 500 reviews does not hit the database 500 times.
let cache = null;
let cachedAt = 0;
const TTL_MS = 30 * 1000;

async function getLevels() {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache;
  try {
    let doc = await KpiClassificationConfig.findOne({ key: 'main' }).lean();
    if (!doc || !Array.isArray(doc.levels) || doc.levels.length === 0) {
      doc = await KpiClassificationConfig.findOneAndUpdate(
        { key: 'main' },
        { $set: { levels: clone(DEFAULT_LEVELS) } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean();
    }
    cache = doc.levels.map(l => ({ key: l.key, label: l.label, min: l.min, color: l.color, bg: l.bg }));
  } catch (err) {
    console.error('kpiClassification: using default levels because:', err.message);
    return clone(DEFAULT_LEVELS);
  }
  cachedAt = Date.now();
  return cache;
}

const clearCache = () => { cache = null; cachedAt = 0; };

// Plain copies of review documents whose `rating` is worked out from final_score right now.
// Only the API response changes. Nothing is written to the database, old saved ratings stay as they are.
async function withLiveRating(reviews) {
  const levels = await getLevels();
  return (reviews || []).map((r) => {
    const o = r && typeof r.toJSON === 'function' ? r.toJSON() : { ...r };
    if (typeof o.final_score === 'number') o.rating = classifyWith(o.final_score, levels).label;
    return o;
  });
}

module.exports = { DEFAULT_LEVELS, classifyWith, getLevels, clearCache, withLiveRating };