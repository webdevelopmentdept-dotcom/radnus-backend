const mongoose = require("mongoose");

const salaryStatementRowSchema = new mongoose.Schema({
  statement_id: { type: mongoose.Schema.Types.ObjectId, ref: "SalaryStatement", required: true },

  order: { type: Number, required: true }, // Excel row order
  type: {
    type: String,
    enum: ["header", "department", "employee", "total", "other"],
    required: true,
  },
  department: { type: String, default: "" },

  // Excel cell values apdiye (number / text / null)
  cells: { type: [mongoose.Schema.Types.Mixed], default: [] },

  status: { type: String, enum: ["draft", "approved"], default: "draft" },
  approvedBy: { type: String, default: "" },
  approvedAt: { type: Date },

  paymentStatus: { type: String, default: "" }, // PENDING / PAID
  paidBy: { type: String, default: "" },        // name or "As per Excel"
  paidAt: { type: Date },

  editedBy: { type: String, default: "" },
  editedAt: { type: Date },
  editHistory: [{
    column: Number,
    oldValue: mongoose.Schema.Types.Mixed,
    newValue: mongoose.Schema.Types.Mixed,
    by: String,
    at: { type: Date, default: Date.now },
  }],

  // Account person -> HR correction request
  correctionRequest: {
    message: { type: String, default: "" },
    by:      { type: String, default: "" },
    at:      { type: Date },
    open:    { type: Boolean, default: false },
  },
}, { timestamps: true });

salaryStatementRowSchema.index({ statement_id: 1, order: 1 });

module.exports = mongoose.model("SalaryStatementRow", salaryStatementRowSchema);