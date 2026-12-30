const mongoose = require("mongoose");

const salaryStatementSchema = new mongoose.Schema({
  month: { type: Number, required: true }, // 1-12
  year:  { type: Number, required: true },

  sheetName: { type: String, default: "" },
  fileName:  { type: String, default: "" },

  // Excel heading row apdiye
  columns: { type: [String], default: [] },
  // merged headings (Deduction, Allowances) ku
  merges: { type: [mongoose.Schema.Types.Mixed], default: [] },

  uploadedBy: { type: String, default: "" },
}, { timestamps: true });

salaryStatementSchema.index({ month: 1, year: 1 }, { unique: true });

module.exports = mongoose.model("SalaryStatement", salaryStatementSchema);