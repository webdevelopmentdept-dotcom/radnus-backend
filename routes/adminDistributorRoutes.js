const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const adminOnly = require("../middleware/adminOnly");
router.use(auth, adminOnly);

const Employee = require("../models/Employee");
const DistributorEnrollment = require("../models/DistributorEnrollment");
const { buildFilter, summarize, sendExcel } = require("../services/distributorService");

// GET /api/admin-distributor/report?staffId=&search=&from=&to=
router.get("/report", async (req, res) => {
  try {
    const data = await DistributorEnrollment.find(buildFilter(req.query)).sort({ enrollmentDate: -1 });
    res.json({ success: true, summary: summarize(data), data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/export", async (req, res) => {
  try {
    const data = await DistributorEnrollment.find(buildFilter(req.query)).sort({ enrollmentDate: -1 }).lean();
    await sendExcel(res, data);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ success: false, message: err.message });
  }
});

// ── ACCESS TOGGLES ───────────────────────────────────────
router.get("/access/employees", async (req, res) => {
  try {
    const filter = {};
    if (req.query.search) filter.name = { $regex: req.query.search, $options: "i" };
    if (req.query.department) filter.department = req.query.department;
    filter.status = { $nin: ["relieved", "fired"] };
    filter.exitType = { $nin: ["relieved", "fired"] };
    const employees = await Employee.find(filter)
      .select("name email department canManageDistributor distributorReportAccess")
      .sort({ name: 1 });
    res.json({ success: true, data: employees });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

const toggle = (field) => async (req, res) => {
  try {
    const emp = await Employee.findByIdAndUpdate(req.params.id, { [field]: !!req.body.enabled }, { new: true }).select(`name ${field}`);
    if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
    res.json({ success: true, data: emp });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
router.patch("/access/:id", toggle("canManageDistributor"));
router.patch("/access/:id/report-access", toggle("distributorReportAccess"));

module.exports = router;