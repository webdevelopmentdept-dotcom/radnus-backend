// models/AchieversConfig.js  one document: the rules of the Achievers' Club (weights, cut-offs, levels)
const mongoose = require('mongoose');

// "member: true" = formal Achievers' Club membership starts from this level (Silver and Gold are recognition only)
const DEFAULT_LEVELS = [
  { key: 'silver',   label: 'Silver Performer',      min: 75,  member: false },
  { key: 'gold',     label: 'Gold Performer',        min: 85,  member: false },
  { key: 'platinum', label: 'Platinum Achiever',     min: 90,  member: true  },
  { key: 'diamond',  label: 'Diamond Achiever',      min: 95,  member: true  },
  { key: 'elite',    label: "MD's Elite Achiever",   min: 100, member: true  },
];
const DEFAULT_STREAKS = [
  { years: 1, label: "Achievers' Club Member" },
  { years: 2, label: 'Star Achiever' },
  { years: 3, label: 'Master Achiever' },
  { years: 5, label: 'Radnus Legend' },
];

const LevelSchema = new mongoose.Schema({
  key: String, label: String, min: Number, member: Boolean,
}, { _id: false });
const StreakSchema = new mongoose.Schema({ years: Number, label: String }, { _id: false });

const AchieversConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'main', unique: true },
  enabled: { type: Boolean, default: true },
  weights: {
    annual_kpi:  { type: Number, default: 50 },
    consistency: { type: Number, default: 20 },
    quality:     { type: Number, default: 10 },
    compliance:  { type: Number, default: 10 },
    skill:       { type: Number, default: 5 },
    team:        { type: Number, default: 5 },
  },
  min_months: { type: Number, default: 9 },              // completed eligible assessment months
  min_avg_kpi: { type: Number, default: 90 },            // annual average KPI
  month_kpi_pct: { type: Number, default: 90 },          // a month "counts" when KPI is at least this
  consistent_months_pct: { type: Number, default: 75 },  // share of eligible months that must count (rounded up)
  levels: { type: [LevelSchema], default: () => DEFAULT_LEVELS.map(l => ({ ...l })) },
  streak_titles: { type: [StreakSchema], default: () => DEFAULT_STREAKS.map(s => ({ ...s })) },
  updated_by_name: { type: String, default: '' },
}, { timestamps: true });

const model = mongoose.models.AchieversConfig || mongoose.model('AchieversConfig', AchieversConfigSchema);
model.DEFAULT_LEVELS = DEFAULT_LEVELS;
model.DEFAULT_STREAKS = DEFAULT_STREAKS;
module.exports = model;