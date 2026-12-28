// models/PipConfig.js  one document: the rules that decide when a PIP alert is raised
const mongoose = require('mongoose');

const PipConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'main', unique: true },
  enabled: { type: Boolean, default: true },
  trigger_below_pct: { type: Number, default: 60 },          // monthly KPI below this counts as "low"
  trigger_consecutive_months: { type: Number, default: 2 },  // this many low months in a row raise an alert
  critical_below_pct: { type: Number, default: 40 },         // one month below this raises an alert at once
  lookback_months: { type: Number, default: 3 },             // latest scored month must be this recent
  duration_days: { type: Number, default: 30 },
  review_days: { type: [Number], default: [7, 14, 21, 30] }, // suggested review checkpoints
  target_pct: { type: Number, default: 75 },                 // score the employee should reach
  extension_days: { type: [Number], default: [15, 30] },
  updated_by_name: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.PipConfig || mongoose.model('PipConfig', PipConfigSchema);