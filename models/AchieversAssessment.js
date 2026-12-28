// models/AchieversAssessment.js  one employee, one assessment year
const mongoose = require('mongoose');
const { Schema } = mongoose;

const HistorySchema = new Schema({
  at: { type: Date, default: Date.now }, by: { type: String, default: '' }, role: { type: String, default: '' },
  action: { type: String, default: '' }, note: { type: String, default: '' },
}, { _id: false });

const AssessmentSchema = new Schema({
  year: { type: Number, required: true },
  employee_id: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  employee_name: { type: String, default: '' },
  employee_code: { type: String, default: '' },
  department: { type: String, default: '' },
  designation: { type: String, default: '' },

  status: { type: String, enum: ['tracking', 'pending_admin', 'approved', 'declined'], default: 'tracking' },

  // ---- worked out by the system from the monthly reviews ----
  monthly: [{ _id: false, period: String, score: Number, excluded: { type: Boolean, default: false } }],
  eligible_months: { type: Number, default: 0 },
  annual_kpi: { type: Number, default: 0 },
  months_90: { type: Number, default: 0 },
  required_90_months: { type: Number, default: 0 },
  consistency: { type: Number, default: 0 },
  auto_checks: {
    months_ok: { type: Boolean, default: false }, avg_ok: { type: Boolean, default: false },
    consistency_ok: { type: Boolean, default: false }, pip_ok: { type: Boolean, default: true },
  },
  auto_eligible: { type: Boolean, default: false },
  remaining: {
    months_left: { type: Number, default: 0 },
    needed_avg: { type: Number, default: null },
    needed_90_months: { type: Number, default: 0 },
    reachable: { type: Boolean, default: true },
  },
  partial_score: { type: Number, default: 0 },
  weighted_score: { type: Number, default: null },        // only when all 4 manual scores are entered
  level_key: { type: String, default: '' },
  level_label: { type: String, default: '' },
  member_eligible: { type: Boolean, default: false },
  blockers: [String],
  milestone_notified: { type: Boolean, default: false },

  // ---- entered by HR / MIS ----
  excluded_months: [{ _id: false, period: String, reason: String, by: String, at: { type: Date, default: Date.now } }],
  quality: { type: Number, default: null },
  compliance: { type: Number, default: null },
  skill: { type: Number, default: null },
  team: { type: Number, default: null },
  checks: {
    quality_ok: { type: Boolean, default: false }, policy_ok: { type: Boolean, default: false },
    training_ok: { type: Boolean, default: false }, notes: { type: String, default: '' },
  },
  inputs_by_name: { type: String, default: '' },
  inputs_at: Date,

  // ---- approval ----
  recommended_by_name: { type: String, default: '' },
  recommended_at: Date,
  approved_by_name: { type: String, default: '' },
  approved_at: Date,
  admin_remark: { type: String, default: '' },
  declined_reason: { type: String, default: '' },

  // ---- membership (after approval) ----
  member_id: { type: String, unique: true, sparse: true },
  streak_years: { type: Number, default: 0 },
  streak_title: { type: String, default: '' },
  valid_until: Date,

  history: [HistorySchema],
}, { timestamps: true });

AssessmentSchema.index({ employee_id: 1, year: 1 }, { unique: true });

module.exports = mongoose.models.AchieversAssessment || mongoose.model('AchieversAssessment', AssessmentSchema);