const express = require("express");
const router = express.Router();
const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");

const cloudinary = require("../config/cloudinary");
const auth = require("../middleware/auth");
const Employee = require("../models/Employee");
const DistributorEnrollment = require("../models/DistributorEnrollment");
const { notifyAdmin } = require("../helpers/adminNotify");
const { generateDistributorPdf } = require("../services/distributorPdf");
const { clean, validate, nextApplicationNo, buildFilter, summarize, sendExcel } = require("../services/distributorService");

// ── Access helpers ───────────────────────────────────────
const getFlags = async (req) => {
  if (req.user?.role === "admin") return { isAdmin: true, canManage: false, canReport: true, name: "Admin" };
  if (req.user?.role === "hr") return { isAdmin: false, canManage: false, canReport: false };
  const emp = await Employee.findById(req.user?.id).select("name canManageDistributor distributorReportAccess");
  return {
    isAdmin: false,
    canManage: !!emp?.canManageDistributor,
    canReport: !!emp?.distributorReportAccess,
    name: emp?.name || "",
  };
};

const canManage = async (req, res, next) => {
  try {
    const f = await getFlags(req);
    if (!f.canManage) return res.status(403).json({ success: false, message: "You don't have access to Distributor Enrollment" });
    req.flags = f;
    next();
  } catch {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

const canReport = async (req, res, next) => {
  try {
    const f = await getFlags(req);
    if (!f.canReport) return res.status(403).json({ success: false, message: "You don't have access to the Distributor report" });
    req.flags = f;
    next();
  } catch {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

// write=true → only the employee who enrolled; write=false → owner, report-access users, admin
const loadEnrollment = (write) => async (req, res, next) => {
  try {
    const f = await getFlags(req);
    const d = await DistributorEnrollment.findById(req.params.id);
    if (!d) return res.status(404).json({ success: false, message: "Enrollment not found" });
    const isOwner = String(d.staffId) === String(req.user?.id);
    const ok = (f.canManage && isOwner) || (!write && (f.isAdmin || f.canReport));
    if (!ok) return res.status(403).json({ success: false, message: "You don't have access to this enrollment" });
    req.flags = f;
    req.enrollment = d;
    next();
  } catch {
    res.status(404).json({ success: false, message: "Enrollment not found" });
  }
};

// ── Upload (Cloudinary) ──────────────────────────────────
const storage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => ({
    folder: "radnus/distributor-documents",
    resource_type: "auto",
    public_id: `${file.fieldname}_${Date.now()}_${Math.round(Math.random() * 1e5)}`,
  }),
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = file.fieldname === "photo"
      ? /^image\//.test(file.mimetype)
      : /^image\/|^application\/pdf$/.test(file.mimetype);
    ok ? cb(null, true) : cb(new Error(file.fieldname === "photo" ? "Photo must be an image" : "Aadhaar must be an image or PDF"));
  },
});
const uploadDocs = upload.fields([{ name: "photo", maxCount: 1 }, { name: "aadhaar", maxCount: 1 }]);
const withUpload = (req, res, next) =>
  uploadDocs(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, message: err.message || "File upload failed" });
    next();
  });

const attachFiles = (d, files) => {
  ["photo", "aadhaar"].forEach((f) => {
    if (files?.[f]?.[0]) d.documents[f] = { url: files[f][0].path, uploadedAt: new Date() };
  });
};

// ── GET /api/distributor/my-access ───────────────────────
router.get("/my-access", auth, async (req, res) => {
  try {
    const f = await getFlags(req);
    res.json({ success: true, canManage: f.canManage, canReport: f.canReport });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET /api/distributor/my — own enrollments ────────────
router.get("/my", auth, canManage, async (req, res) => {
  try {
    const data = await DistributorEnrollment.find({ ...buildFilter(req.query), staffId: req.user.id }).sort({ enrollmentDate: -1 });
    res.json({ success: true, data, total: data.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── REPORT (read-only) ───────────────────────────────────
router.get("/report", auth, canReport, async (req, res) => {
  try {
    const data = await DistributorEnrollment.find(buildFilter(req.query)).sort({ enrollmentDate: -1 });
    res.json({ success: true, summary: summarize(data), data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/report/export", auth, canReport, async (req, res) => {
  try {
    const data = await DistributorEnrollment.find(buildFilter(req.query)).sort({ enrollmentDate: -1 }).lean();
    await sendExcel(res, data);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ success: false, message: err.message });
  }
});

// ── CREATE  POST /api/distributor/create (multipart) ─────
router.post("/create", auth, canManage, withUpload, async (req, res) => {
  try {
    const data = clean(req.body);
    const errors = validate(data, { photo: !!req.files?.photo?.[0], aadhaar: !!req.files?.aadhaar?.[0] });
    if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });

    const dup = await DistributorEnrollment.findOne({ aadhaarNo: data.aadhaarNo }).select("applicationNo");
    if (dup) return res.status(409).json({ success: false, message: `This Aadhaar is already enrolled (${dup.applicationNo})` });

    const d = new DistributorEnrollment({ ...data, staffId: req.user.id, staffName: req.flags.name });
    attachFiles(d, req.files);
    d.applicationNo = await nextApplicationNo();
    await d.save();

    notifyAdmin({
      type: "admin_distributor",
      title: "New Distributor Enrolled 🤝",
      message: `${d.customerName} (${d.applicationNo}) — enrolled by ${d.staffName}.`,
      link: "/admin/distributor",
    });
    res.status(201).json({ success: true, data: d });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ── PDF / SINGLE / UPDATE ────────────────────────────────
router.get("/:id/pdf", auth, loadEnrollment(false), async (req, res) => {
  try {
    const pdf = await generateDistributorPdf(req.enrollment.toObject());
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${req.enrollment.applicationNo}.pdf"`);
    res.send(pdf);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/:id", auth, loadEnrollment(false), (req, res) => {
  res.json({ success: true, data: req.enrollment });
});

router.put("/:id", auth, loadEnrollment(true), withUpload, async (req, res) => {
  try {
    const d = req.enrollment;
    const data = clean({ ...d.toObject(), ...req.body });
    const errors = validate(data, {
      photo: !!(req.files?.photo?.[0] || d.documents?.photo?.url),
      aadhaar: !!(req.files?.aadhaar?.[0] || d.documents?.aadhaar?.url),
    });
    if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });

    const dup = await DistributorEnrollment.findOne({ aadhaarNo: data.aadhaarNo, _id: { $ne: d._id } }).select("applicationNo");
    if (dup) return res.status(409).json({ success: false, message: `This Aadhaar is already enrolled (${dup.applicationNo})` });

    Object.assign(d, data);
    attachFiles(d, req.files);
    await d.save();
    res.json({ success: true, data: d });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

module.exports = router;