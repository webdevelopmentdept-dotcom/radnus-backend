const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  complaint: { type: mongoose.Schema.Types.ObjectId, ref: "Complaint", index: true },
  complaintNo: { type: String, default: "" },
  action: { type: String, required: true },
  actorRole: { type: String, default: "" }, // admin | committee
  actorName: { type: String, default: "" },
  at: { type: Date, default: Date.now, index: true },
});

module.exports = mongoose.model("ComplaintAccessLog", schema);