// models/Pip.js  one Performance Improvement Plan for one employee
const mongoose = require('mongoose');
const { Schema } = mongoose;

const HistorySchema = new Schema({
  at: { type: Date, default: Date.now },
  by: { type: String, default: '' },
  role: { type: String, default: '' },
  action: { type: String, default: '' },
  note: { type: String, default: '' },
}, { _id: false });

const ReviewSchema = new Schema({
  day: { type: Number, default: 0 },
  date: { type: Date, default: Date.now },
  score: { type: Number, min: 0, max: 100 },
  manager_feedback: { type: String, default: '' },
  hr_comment: { type: String, default: '' },
  reviewed_by_name: { type: String, default: '' },
  employee_confirmed_at: Date,          // employee pressed "I have read this review"
});

const TrainingSchema = new Schema({
  title: { type: String, required: true, trim: true },
  status: { type: String, enum: ['planned', 'done'], default: 'planned' },
});

const PipSchema = new Schema({
  pip_ref: { type: String, unique: true },
  employee_id: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  employee_name: { type: String, default: '' },
  employee_code: { type: String, default: '' },
  department: { type: String, default: '' },
  designation: { type: String, default: '' },

  trigger_type: { type: String, enum: ['consecutive_low', 'critical', 'manual'], default: 'consecutive_low' },
  trigger_key: { type: String, unique: true, sparse: true },   // employeeId:latestMonth, stops duplicate alerts
  trigger_months: [{ _id: false, period: String, score: Number }],
  trigger_reason: { type: String, default: '' },

  status: {
    type: String,
    enum: ['alert', 'pending_admin', 'active', 'extended', 'successful', 'unsuccessful', 'dismissed'],
    default: 'alert',
  },

  hr_checks: {
    target_fair: { type: Boolean, default: false },
    leave_checked: { type: Boolean, default: false },
    system_issue_checked: { type: Boolean, default: false },
    notes: { type: String, default: '' },
  },
  root_cause: { type: String, default: '' },
  training: [TrainingSchema],
  recommended_by_name: { type: String, default: '' },
  recommended_at: Date,

  approved_by_name: { type: String, default: '' },
  approved_at: Date,
  admin_remark: { type: String, default: '' },

  dismissed_reason: { type: String, default: '' },
  dismissed_by_name: { type: String, default: '' },
  dismissed_at: Date,

  start_date: Date,
  end_date: Date,
  target_pct: { type: Number, default: 75 },
  initial_score: Number,
  extension_count: { type: Number, default: 0 },
  reviews: [ReviewSchema],

  employee_acknowledged_at: Date,
  employee_explanation: { type: String, default: '' },

  outcome: {
    result: { type: String, default: '' },
    remark: { type: String, default: '' },
    final_score: Number,
    decided_by_name: { type: String, default: '' },
    decided_at: Date,
  },

  history: [HistorySchema],
}, { timestamps: true });

PipSchema.index({ employee_id: 1, status: 1 });

module.exports = mongoose.models.Pip || mongoose.model('Pip', PipSchema);