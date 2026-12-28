// models/ModuleAlert.js  "a new module has started" alert, shown on the employee dashboard
const mongoose = require('mongoose');

const ModuleAlertSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 100 },
  message: { type: String, default: '', trim: true, maxlength: 300 },
  link: { type: String, required: true },
  start_date: { type: Date, required: true },
  active: { type: Boolean, default: true },
  viewed_by: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],
  created_by_name: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.ModuleAlert || mongoose.model('ModuleAlert', ModuleAlertSchema);