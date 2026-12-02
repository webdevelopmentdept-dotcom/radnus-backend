const mongoose = require("mongoose");

// single-document settings (key = "default")
const schema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    ackHours: { type: Number, default: 24 },   // reviewed within N hours
    warnDays: { type: Number, default: 75 },   // "nearing deadline" from N days
    closeDays: { type: Number, default: 90 },  // must be closed within N days
    staleDays: { type: Number, default: 7 },   // assigned member: no update for N days
  },
  { timestamps: true }
);

module.exports = mongoose.model("ComplaintSettings", schema);