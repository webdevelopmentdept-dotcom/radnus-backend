// Admin  → full access
// Committee member (active, employee token) → access to ASSIGNED complaints only
// HR     → always blocked
const mongoose = require("mongoose");
const ComplaintCommittee = require("../models/ComplaintCommittee");

module.exports = async (req, res, next) => {
  try {
    if (req.user?.role === "admin") {
      req.cAccess = { role: "admin" };
      return next();
    }
    if (req.user?.role || !mongoose.isValidObjectId(req.user?.id)) {
      return res.status(403).json({ success: false, message: "COMPLAINT_ACCESS_DENIED" });
    }
    const m = await ComplaintCommittee.findOne({ employee: req.user.id, active: true }).lean();
    if (!m) return res.status(403).json({ success: false, message: "COMPLAINT_ACCESS_DENIED" });

    req.cAccess = { role: "committee", memberId: m._id, employeeId: String(req.user.id), name: m.name };
    next();
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
};