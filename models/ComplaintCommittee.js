const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true, unique: true },
    name: { type: String, default: "" },
    employeeCode: { type: String, default: "" },
    department: { type: String, default: "" },
    role: { type: String, enum: ["presiding", "member"], default: "member" },
    active: { type: Boolean, default: true },
    addedBy: { type: String, default: "Admin" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("ComplaintCommittee", schema);