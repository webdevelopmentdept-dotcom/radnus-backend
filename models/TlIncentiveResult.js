// models/TlIncentiveResult.js
// One row = one team member who reached the KPI threshold in a month, earning the leader an amount.
// Level / amount / leader are SNAPSHOTS taken when the member became eligible.
const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  leader_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  member_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  period:    { type: String, required: true },            // "November 2026" (same format as KPI period)

  level:     { type: String, enum: ['senior', 'junior'], required: true },
  amount:    { type: Number, required: true },
  threshold: { type: Number, default: 50 },
  kpi_score: { type: Number, default: 0 },                // latest avg % seen
  eligible_at: { type: Date, default: Date.now },

  status:    { type: String, enum: ['eligible', 'approved', 'paid'], default: 'eligible' },
  paid_at:   { type: Date, default: null },
  paid_by_name: { type: String, default: '' },
}, { timestamps: true });

// A member can earn only once per month
schema.index({ member_id: 1, period: 1 }, { unique: true });
schema.index({ leader_id: 1, period: 1 });

module.exports = mongoose.model('TlIncentiveResult', schema);