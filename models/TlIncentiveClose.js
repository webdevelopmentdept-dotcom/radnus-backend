// models/TlIncentiveClose.js
// Created when HR pays a leader's incentive for a month -> that leader's month is CLOSED
// (no member can be added / removed any more).
const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  leader_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  period:    { type: String, required: true },
  total:     { type: Number, default: 0 },
  member_count: { type: Number, default: 0 },
   // old documents (created before the approve step existed) were already paid -> default 'paid'
  status:    { type: String, enum: ['approved', 'paid'], default: 'paid' },
  approved_at: { type: Date, default: null },
  approved_by_name: { type: String, default: '' },
  paid_at:   { type: Date, default: null },
  paid_by_name: { type: String, default: '' },
}, { timestamps: true });

schema.index({ leader_id: 1, period: 1 }, { unique: true });

module.exports = mongoose.model('TlIncentiveClose', schema);