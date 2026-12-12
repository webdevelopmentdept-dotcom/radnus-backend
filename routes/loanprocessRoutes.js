const express = require("express");
const router = express.Router();
const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const cloudinary = require("../config/cloudinary");
const mongoose = require("mongoose");
const ExcelJS = require("exceljs");

const LoanCustomer = require("../models/LoanCustomer");
const LoanDraft = require("../models/LoanDraft");
const auth = require("../middleware/auth");
const { createNotification } = require("../helpers/notificationHelper");
const { reappRowData } = require("../helpers/reapplication");
// ── Document payment → incentive mapping (server is the source of truth) ──
const DOC_PAYMENT_INCENTIVE_MAP = { 5000: 150, 10000: 400 };
const DOC_PAYMENT_ALLOWED = Object.keys(DOC_PAYMENT_INCENTIVE_MAP).map(Number);
const FU_TEXT = { PENDING: "Pending", PROCESS: "Process", SANCTIONED: "Sanctioned", REJECTED: "Rejected", FORWARDED: "Forwarded", COMPLETED: "Completed", NOT_COMPLETED: "Not Completed" };
const isFuRejected = (c) => c.followup?.dicOffice?.state === "REJECTED" || c.followup?.bank?.state === "REJECTED";
// ── Loan Incentive approval — HR (fixed login) or Admin only ──
// Deliberately separate from canManageLoanProcess: HR is blocked from the
// general Loan Process module, but HR does approve/pay loan incentives.
const canApproveLoanIncentive = async (req, res, next) => {
  if (req.user?.role === "admin" || req.user?.role === "hr") return next();
  try {
    const Employee = require("../models/Employee");
    const emp = await Employee.findById(req.user?.id).select("name canApproveLoanIncentive");
    if (emp?.canApproveLoanIncentive) {
      req.loanIncentiveEmployee = emp;
      return next();
    }
  } catch (err) { }
  return res.status(403).json({ success: false, message: "You don't have access to Loan Incentive approvals" });
};

// ── HR (fixed login) or Admin only — for managing WHO gets Loan Incentive
// Payout access (Accounts-team toggle).
const hrOrAdminOnly = (req, res, next) => {
  if (req.user?.role === "admin" || req.user?.role === "hr") return next();
  return res.status(403).json({ success: false, message: "You don't have access to this" });
};

const actorNameFor = (req) =>
  req.actor?.name ||
  (req.user?.role === "hr" ? "HR" :
    req.user?.role === "admin" ? "Admin" :
      req.loanIncentiveEmployee?.name || req.user?.name || "Accounts");

// ── Auth check — only employees with canManageLoanProcess OR hr role ───────
const canManageLoanProcess = async (req, res, next) => {
  try {
    // Admin → full access always
    if (req.user?.role === "admin") return next();

    // HR → explicitly BLOCKED from this module
    if (req.user?.role === "hr") {
      return res.status(403).json({ success: false, message: "HR does not have access to Loan Process module" });
    }

    // BDE Employee → allowed only if canManageLoanProcess flag is ON
    const Employee = require("../models/Employee");
    const employee = await Employee.findById(req.user?.id).select("canManageLoanProcess");
    if (!employee || !employee.canManageLoanProcess) {
      return res.status(403).json({ success: false, message: "You don't have access to Loan Process module" });
    }
    next();
  } catch (err) {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

// Telecaller OR Application person OR admin
const canAccessLoanProcess = async (req, res, next) => {
  try {
    if (req.user?.role === "admin") return next();
    if (req.user?.role === "hr") {
      return res.status(403).json({ success: false, message: "HR does not have access to Loan Process module" });
    }
    const Employee = require("../models/Employee");
    const emp = await Employee.findById(req.user?.id).select("canManageLoanProcess isLoanProcessHead");
    if (emp && (emp.canManageLoanProcess || emp.isLoanProcessHead)) return next();
    return res.status(403).json({ success: false, message: "You don't have access to Loan Process module" });
  } catch (err) {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

// Write routes: telecaller own customer mattum thodalaam (admin bypass)
const ownCustomerOnly = async (req, res, next) => {
  try {
    if (req.user?.role === "admin") return next();
    const cust = await LoanCustomer.findById(req.params.id).select("staffId");
    if (!cust) return res.status(404).json({ success: false, message: "Customer not found" });
    if (String(cust.staffId) !== String(req.user?.id)) {
      return res.status(403).json({ success: false, message: "You can only modify your own customers" });
    }
    next();
  } catch (err) {
    res.status(404).json({ success: false, message: "Customer not found" });
  }
};

const canViewLoanProcessReport = async (req, res, next) => {
  try {
    if (req.user?.role === "admin") return next();
    if (req.user?.role === "hr") {
      return res.status(403).json({ success: false, message: "HR does not have access to Loan Process reports" });
    }
    const Employee = require("../models/Employee");
    const employee = await Employee.findById(req.user?.id).select("loanProcessReportAccess");
    if (!employee || !employee.loanProcessReportAccess) {
      return res.status(403).json({ success: false, message: "You don't have access to the Loan Process report" });
    }
    next();
  } catch (err) {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

// ── Cloudinary storage — same pattern as routes/productRoutes.js ───────────
const storage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => ({
    folder: "radnus-connect/loan-documents",
    resource_type: "auto", // handles both images and pdfs
    public_id: `${file.fieldname}_${Date.now()}_${Math.round(Math.random() * 1e5)}`,
  }),
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB per file
});

// The 10 govt document fields — used both for upload.fields() and the loop below
const DOC_FIELDS = [
  "aadharCard",
  "passportPhoto",
  "signature",
  "study10th12th",
  "community",
  "pancard",
  "rationCard",
  "bankPassbook",
  "gasBill",
  "ebBill",
];

const uploadDocs = upload.fields(DOC_FIELDS.map((name) => ({ name, maxCount: 1 })));

// Family details: Marital Status mandatory; spouse fields only when Married
const familyFields = (b) => {
  const married = b.maritalStatus === "Married";
  return {
    fatherName: String(b.fatherName || "").trim(),
    fatherOccupation: String(b.fatherOccupation || "").trim(),
    maritalStatus: b.maritalStatus,
    spouseName: married ? String(b.spouseName || "").trim() : "",
    spouseOccupation: married ? String(b.spouseOccupation || "").trim() : "",
  };
};
const MARITAL_OK = ["Married", "Unmarried"];

// Alternate contact: optional. If filled → valid 10 digit mobile & must differ from main contact
const ALT_PHONE_RE = /^[6-9]\d{9}$/;
const altContactError = (main, alt) => {
  const a = String(alt || "").trim();
  if (!a) return null;
  if (!ALT_PHONE_RE.test(a)) return "Alternate contact number must be a valid 10 digit mobile number";
  if (a === String(main || "").trim()) return "Alternate contact number must be different from Contact No";
  return null;
};

// ── Notify Application team (bell + web push) — used by /create and /drafts/:id/submit ──
async function notifyApplicationHeads(customer, excludeId) {
  try {
    const Employee = require("../models/Employee");
    const heads = await Employee.find({
      isLoanProcessHead: true,
      _id: { $ne: excludeId },
    }).select("_id");

    await Promise.all(
      heads.map((h) =>
        createNotification({
          recipient_id: String(h._id),
          recipient_role: "employee",
          type: "loan_application",
          title: "New application received",
          message: `${customer.customerName} (${customer.scheme || "—"}, ₹${(customer.loanValue || 0).toLocaleString("en-IN")}) added by ${customer.staffName} — take this application.`,
          link: "/employee/loan-process",
        })
      )
    );
  } catch (e) {
    console.error("Application notify error:", e.message);
  }
}

// ══════════════════════════════════════════════════════
//  TAB 1 — CREATE CUSTOMER (with document upload)
//  POST /api/loan-process/create
// ══════════════════════════════════════════════════════
router.post("/create", auth, canManageLoanProcess, (req, res, next) => {
  uploadDocs(req, res, (err) => {
    if (err) {
      console.error("Upload error:", err);
      return res.status(400).json({
        success: false,
        message:
          err.code === "LIMIT_FILE_SIZE"
            ? "One of the documents is larger than 5MB. Please upload a smaller file."
            : err.message || "File upload failed",
      });
    }
    next();
  });
}, async (req, res) => {
  try {
    const {
      customerName,
      loanDate,
      communicationAddress,
      unitAddress,
      businessType,
      businessSubType,
      scheme,
      loanValue,
      contactNo,
      alternateContactNo,
      mailId,
      bankName,
      ifscCode,
    } = req.body;

    if (!customerName || !contactNo) {
      return res.status(400).json({ success: false, message: "Customer name and contact number required" });
    }

    const altErr = altContactError(contactNo, alternateContactNo);
    if (altErr) return res.status(400).json({ success: false, message: altErr });

    if (!MARITAL_OK.includes(req.body.maritalStatus)) {
      return res.status(400).json({ success: false, message: "Marital status (Married / Unmarried) is required" });
    }

    // Build documents object from uploaded files (req.files)
    const documents = {};
    DOC_FIELDS.forEach((field) => {
      if (req.files && req.files[field] && req.files[field][0]) {
        documents[field] = {
          url: req.files[field][0].path,
          uploadedAt: new Date(),
          status: "uploaded",
        };
      }
    });

    // Staff info from JWT (req.user.id set by auth middleware)
    const Employee = require("../models/Employee");
    const staff = await Employee.findById(req.user.id).select("name");

    const customer = await LoanCustomer.create({
      customerName,
      loanDate: loanDate ? new Date(loanDate) : Date.now(),
      communicationAddress,
      unitAddress,
      businessType,
      businessSubType,
      scheme,
      loanValue: Number(loanValue) || 0,
      contactNo,
      alternateContactNo: String(alternateContactNo || "").trim(),
      mailId,
      bankName,
      ifscCode,
      ...familyFields(req.body),
      staffId: req.user.id,
      staffName: staff?.name || "Unknown",
      documents,
    });

    // ── Notify Application team (bell + web push) — helper function (keela irukku)
    await notifyApplicationHeads(customer, req.user.id);

    res.json({ success: true, customer });
  } catch (err) {
    console.error("Loan customer create error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  TAB 2 — LIST ALL CUSTOMERS (checklist view)
//  GET /api/loan-process/all
//  Optional query: ?staffId=... to filter by telecaller
// ══════════════════════════════════════════════════════
router.get("/all", auth, canAccessLoanProcess, async (req, res) => {
  try {
    const filter = {};

    if (req.user?.role === "admin") {
      if (req.query.staffId) filter.staffId = req.query.staffId;
    } else {
      const Employee = require("../models/Employee");
      const emp = await Employee.findById(req.user.id).select("canManageLoanProcess isLoanProcessHead");

      if (req.query.viewAll === "true") {
        // View Details tab: Application person mattum, ella telecaller data
        if (!emp?.isLoanProcessHead) {
          return res.status(403).json({ success: false, message: "You don't have Application access" });
        }
        if (req.query.staffId) filter.staffId = req.query.staffId;
      } else {
        // Customer Data / Checklist tab: Telecaller mattum, own data
        if (!emp?.canManageLoanProcess) {
          return res.status(403).json({ success: false, message: "You don't have Telecaller access" });
        }
        filter.staffId = req.user.id;
      }
    }

    if (req.query.status) filter.status = req.query.status;

    const customers = await LoanCustomer.find(filter)
      .populate("staffId", "name email")
      .sort(req.query.viewAll === "true" ? { loanDate: 1, createdAt: 1 } : { createdAt: -1 });
    res.json({ success: true, data: customers, total: customers.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/my-access", auth, async (req, res) => {
  try {
    if (req.user?.role === "admin") {
      return res.json({ success: true, isTelecaller: true, isApplication: true });
    }
    if (req.user?.role === "hr") {
      return res.json({ success: true, isTelecaller: false, isApplication: false });
    }
    const Employee = require("../models/Employee");
    const emp = await Employee.findById(req.user?.id).select("canManageLoanProcess isLoanProcessHead");
    res.json({
      success: true,
      isTelecaller: !!emp?.canManageLoanProcess,
      isApplication: !!emp?.isLoanProcessHead,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Application team + Followup team summaries (from the given customers) ──
const buildTeamSummaries = (customers) => {
  const appMap = {};
  const fuMap = {};
  let followupUnassigned = 0;

  customers.forEach((c) => {
    // Application
    const ao = c.application?.assignedTo;
    if (ao?.employeeId) {
      const k = String(ao.employeeId);
      if (!appMap[k]) appMap[k] = { _id: k, name: ao.name || "Unknown", taken: 0, inProgress: 0, completed: 0, completedValue: 0, reapplied: 0 };
      appMap[k].taken += 1;
      if ((c.application?.reapplication?.count || 0) > 0) appMap[k].reapplied += 1;
      if (c.application?.status === "COMPLETED") {
        appMap[k].completed += 1;
        appMap[k].completedValue += c.loanValue || 0;
      } else {
        appMap[k].inProgress += 1;
      }
    }

    // Followup
    const fu = c.followup;
    if (!fu?.status || fu.status === "NONE") return;
    const fo = fu.assignedTo;
    if (!fo?.employeeId) {
      if (fu.status === "PENDING") followupUnassigned += 1;
      return;
    }
    const k = String(fo.employeeId);
    if (!fuMap[k]) {
      fuMap[k] = {
        _id: k, name: fo.name || "Unknown", taken: 0, pending: 0, rejected: 0, sanctioned: 0, sanctionedValue: 0,
        // pending leads — DIC Office / Bank state-wise counts
        dicPending: 0, dicRejected: 0, dicForwarded: 0, dicNotCompleted: 0,
        bankPending: 0, bankProcess: 0, bankRejected: 0, bankNotCompleted: 0,
      };
    }
    fuMap[k].taken += 1;
    if (fu.status === "COMPLETED") {
      fuMap[k].sanctioned += 1;
      fuMap[k].sanctionedValue += c.loanValue || 0;
    } else {
      fuMap[k].pending += 1; // Rejected-um pending kulla dhaan
      if (fu.dicOffice?.state === "REJECTED" || fu.bank?.state === "REJECTED") fuMap[k].rejected += 1;

      const dic = fu.dicOffice?.state;
      if (dic === "PENDING") fuMap[k].dicPending += 1;
      else if (dic === "REJECTED") fuMap[k].dicRejected += 1;
      else if (dic === "FORWARDED") fuMap[k].dicForwarded += 1;
      else if (dic === "NOT_COMPLETED") fuMap[k].dicNotCompleted += 1;

      const bank = fu.bank?.state;
      if (bank === "PENDING") fuMap[k].bankPending += 1;
      else if (bank === "PROCESS") fuMap[k].bankProcess += 1;
      else if (bank === "REJECTED") fuMap[k].bankRejected += 1;
      else if (bank === "NOT_COMPLETED") fuMap[k].bankNotCompleted += 1;
    }
  });

  const applicationBreakdown = Object.values(appMap)
    .map((s) => ({ ...s, completionRate: s.taken ? Math.round((s.completed / s.taken) * 100) : 0 }))
    .sort((a, b) => b.completed - a.completed || b.taken - a.taken);

  const followupBreakdown = Object.values(fuMap)
    .map((s) => ({ ...s, sanctionRate: s.taken ? Math.round((s.sanctioned / s.taken) * 100) : 0 }))
    .sort((a, b) => b.sanctioned - a.sanctioned || b.taken - a.taken);

  return { applicationBreakdown, followupBreakdown, followupUnassigned };
};


router.get("/report", auth, canViewLoanProcessReport, async (req, res) => {
  try {
    const filter = {};
    if (req.query.staffId) filter.staffId = req.query.staffId;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.dateFrom || req.query.dateTo) {
      filter.loanDate = {};
      if (req.query.dateFrom) filter.loanDate.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo) filter.loanDate.$lte = new Date(`${req.query.dateTo}T23:59:59`);
    }

    const customers = await LoanCustomer.find(filter)
      .select("-documents")
      .populate("staffId", "name email")
      .sort({ createdAt: -1 });

    // aggregate() la Mongoose auto-cast pannaadhu, so staffId-a ObjectId-a maathanum
    const aggFilter = { ...filter };
    if (filter.staffId && mongoose.Types.ObjectId.isValid(filter.staffId)) {
      aggFilter.staffId = new mongoose.Types.ObjectId(filter.staffId);
    }

    const staffBreakdown = await LoanCustomer.aggregate([
      { $match: aggFilter },
      {
        $group: {
          _id: "$staffId",
          staffName: { $first: "$staffName" },
          applications: { $sum: 1 },
          revenue: { $sum: "$loanValue" },
          completedCount: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] } },
          // Document Payment collected (stage ticked + amount entered)
          docPaymentCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$checklist.documentPayment", true] }, { $gt: [{ $ifNull: ["$checklistAmounts.documentPayment", 0] }, 0] }] },
                1, 0,
              ],
            },
          },
          docPaymentTotal: {
            $sum: {
              $cond: [
                { $eq: ["$checklist.documentPayment", true] },
                { $ifNull: ["$checklistAmounts.documentPayment", 0] },
                0,
              ],
            },
          },
        },
      },
      {
        $project: {
          staffName: 1, applications: 1, revenue: 1, completedCount: 1, docPaymentCount: 1, docPaymentTotal: 1,
          conversionRate: {
            $cond: [{ $eq: ["$applications", 0] }, 0, { $round: [{ $multiply: [{ $divide: ["$completedCount", "$applications"] }, 100] }, 0] }],
          },
        },
      },
      { $sort: { revenue: -1 } },
    ]);

    const { applicationBreakdown, followupBreakdown, followupUnassigned } = buildTeamSummaries(customers);

    res.json({
      success: true,
      data: customers,
      staffBreakdown,
      applicationBreakdown,
      followupBreakdown,
      followupUnassigned,
      total: customers.length,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Per-stage Excel columns: Status + Date + Remarks (+ Amount for Document Payment) ──
const EXPORT_STAGES = [
  { key: "cibilVerification", label: "CIBIL Verification" },
  { key: "documentCollection", label: "Document Collection" },
  { key: "applicationProcess", label: "Application Process" },
  { key: "quotation", label: "Quotation" },
  { key: "auditorReference", label: "Auditor Reference" },
  { key: "documentPayment", label: "Document Payment" },
  { key: "finalisationVerification", label: "Finalisation & Verification" },
  { key: "finalSubmission", label: "Final Submission" },
  { key: "courier", label: "Courier" },
  { key: "completed", label: "Completed" },
];

const STAGE_COLUMNS = EXPORT_STAGES.flatMap((st) => {
  const cols = [
    { header: st.label, key: st.key, width: 16 },
    { header: `${st.label} - Date`, key: `${st.key}_date`, width: 14 },
    { header: `${st.label} - Remarks`, key: `${st.key}_remark`, width: 28 },
  ];
  if (st.key === "documentPayment") {
    cols.push({ header: "Document Payment - Amount (₹)", key: "documentPayment_amount", width: 22 });
  }
  return cols;
});

const fmtExportDate = (d) =>
  d ? new Date(d).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" }) : "";

const stageRowData = (c) => {
  const out = {};
  EXPORT_STAGES.forEach((st) => {
    out[st.key] = c.checklist?.[st.key] ? "Yes" : "No";
    out[`${st.key}_date`] = fmtExportDate(c.checklistDates?.[st.key]);
    out[`${st.key}_remark`] = c.checklistRemarks?.[st.key] || "";
  });
  const amt = c.checklistAmounts?.documentPayment;
  out.documentPayment_amount = c.documentPaymentExternal ? "Elsewhere" : amt != null ? Number(amt) : "";
  return out;
};

router.all("/report/export", auth, canViewLoanProcessReport, async (req, res) => {
  try {
    const filter = {};
    if (req.query.staffId) filter.staffId = req.query.staffId;
    if (req.query.status) filter.status = req.query.status;

    // ⬇️ ITHU RENDU BLOCK ADD PANNANUM (idhu than fix)
    if (req.query.dateFrom || req.query.dateTo) {
      filter.loanDate = {};
      if (req.query.dateFrom) filter.loanDate.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo) filter.loanDate.$lte = new Date(`${req.query.dateTo}T23:59:59`);
    }
    if (req.query.search) {
      filter.customerName = { $regex: req.query.search, $options: "i" };
    }

    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    if (ids) filter._id = { $in: ids };

    const customers = await LoanCustomer.find(filter)
      .select("-documents")
      .populate("staffId", "name email")
      .sort({ createdAt: -1 });

    if (ids) {
      const pos = new Map(ids.map((id, i) => [String(id), i]));
      customers.sort((a, b) => pos.get(String(a._id)) - pos.get(String(b._id)));
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Radnus Connect";
    workbook.created = new Date();
    const sheet = workbook.addWorksheet("Loan Process Report", { views: [{ state: "frozen", ySplit: 1 }] });

    sheet.columns = [
      { header: "Customer Name", key: "customerName", width: 24 },
      { header: "Contact No", key: "contactNo", width: 15 },
      { header: "Alternate Contact No", key: "alternateContactNo", width: 18 },
      { header: "Mail ID", key: "mailId", width: 26 },
      { header: "Telecaller", key: "staffName", width: 18 },
      { header: "Loan Date", key: "loanDate", width: 14 },
      { header: "Business Type", key: "businessType", width: 20 },
      { header: "Scheme", key: "scheme", width: 12 },
      { header: "Loan Value (₹)", key: "loanValue", width: 16 },
      { header: "Bank Name", key: "bankName", width: 18 },
      { header: "IFSC Code", key: "ifscCode", width: 14 },
      { header: "Communication Address", key: "communicationAddress", width: 30 },
      { header: "Unit Address", key: "unitAddress", width: 30 },
      { header: "Status", key: "status", width: 14 },
      { header: "Progress %", key: "processPercent", width: 12 },
      ...STAGE_COLUMNS,
      { header: "Reason For Pending", key: "reasonForPending", width: 26 },
      { header: "Application Handled By", key: "appBy", width: 22 },
      { header: "Application Status", key: "appStatus", width: 18 },
      { header: "Application Date", key: "appDate", width: 16 },
      { header: "Reapplication", key: "reappYes", width: 14 },
      { header: "Reapplied Count", key: "reappCount", width: 14 },
      { header: "Reapplied Dates", key: "reappDates", width: 22 },
      { header: "Reapplication Reason", key: "reappReason", width: 30 },
      { header: "Followup Handled By", key: "fuBy", width: 22 },
      { header: "Followup Status", key: "fuStatus", width: 20 },
      { header: "DIC Office", key: "fuDic", width: 16 },
      { header: "DIC Reason", key: "fuDicReason", width: 28 },
      { header: "Bank Process", key: "fuBank", width: 16 },
      { header: "Bank Reason", key: "fuBankReason", width: 28 },
      { header: "Followup Completed Date", key: "fuDate", width: 20 },
    ];

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
    headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2A3EB1" } };
    headerRow.alignment = { vertical: "middle", horizontal: "left" };
    headerRow.height = 20;

    customers.forEach((c) => {
      sheet.addRow({
        customerName: c.customerName || "",
        contactNo: c.contactNo || "",
        alternateContactNo: c.alternateContactNo || "",
        mailId: c.mailId || "",
        staffName: c.staffId?.name || c.staffName || "Unknown",
        loanDate: c.loanDate ? new Date(c.loanDate).toLocaleDateString("en-IN") : "",
        businessType: c.businessType || "",
        scheme: c.scheme || "",
        loanValue: c.loanValue || 0,
        bankName: c.bankName || "",
        ifscCode: c.ifscCode || "",
        communicationAddress: c.communicationAddress || "",
        unitAddress: c.unitAddress || "",
        status: c.status === "COMPLETED" ? "Completed" : "In Progress",
        processPercent: c.processPercent ?? 0,
        ...stageRowData(c),
        reasonForPending: c.reasonForPending || "",
        ...reappRowData(c),
        appBy: c.application?.assignedTo?.name || "",
        appStatus:
          c.application?.status === "COMPLETED" ? "Completed"
            : c.application?.assignedTo?.employeeId ? "In Progress" : "Not Taken",
        appDate:
          c.application?.status === "COMPLETED" && c.application?.completedAt
            ? new Date(c.application.completedAt).toLocaleDateString("en-IN") : "",
        fuBy: c.followup?.status && c.followup.status !== "NONE" ? (c.followup.assignedTo?.name || "Unassigned") : "",
        fuStatus:
          c.followup?.status === "COMPLETED" ? "Sanctioned"
            : c.followup?.status === "PENDING" ? (isFuRejected(c) ? "Rejected" : "Pending")
              : "",
        fuDic: FU_TEXT[c.followup?.dicOffice?.state] || "",
        fuDicReason: c.followup?.dicOffice?.reason || "",
        fuBank: FU_TEXT[c.followup?.bank?.state] || "",
        fuBankReason: c.followup?.bank?.reason || "",
        fuDate: c.followup?.status === "COMPLETED" && c.followup?.completedAt
          ? new Date(c.followup.completedAt).toLocaleDateString("en-IN") : "",
      });
    });

    sheet.getColumn("loanValue").numFmt = "₹#,##0";
    sheet.getColumn("documentPayment_amount").numFmt = "₹#,##0";
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columns.length } };

    // ── Employee-wise Summary sheet ─────────────────────────────────────
    const staffMap = {};
    customers.forEach((c) => {
      const key = c.staffId?._id?.toString() || c.staffId?.toString() || c.staffName || "unknown";
      const name = c.staffId?.name || c.staffName || "Unknown";
      if (!staffMap[key]) staffMap[key] = { staffName: name, applications: 0, revenue: 0, completedCount: 0, docPaymentCount: 0, docPaymentTotal: 0 };
      staffMap[key].applications += 1;
      staffMap[key].revenue += c.loanValue || 0;
      if (c.status === "COMPLETED") staffMap[key].completedCount += 1;
      // Document Payment collected = stage ticked + amount entered
      const docAmt = Number(c.checklistAmounts?.documentPayment) || 0;
      if (c.checklist?.documentPayment && docAmt > 0) {
        staffMap[key].docPaymentCount += 1;
        staffMap[key].docPaymentTotal += docAmt;
      }
    });

    const staffRows = Object.values(staffMap).sort((a, b) => b.revenue - a.revenue);

    const staffSheet = workbook.addWorksheet("Employee-wise Summary", { views: [{ state: "frozen", ySplit: 1 }] });
    staffSheet.columns = [
      { header: "Rank", key: "rank", width: 8 },
      { header: "Employee", key: "staffName", width: 22 },
      { header: "Applications", key: "applications", width: 14 },
      { header: "Revenue (₹)", key: "revenue", width: 16 },
      { header: "Completed", key: "completedCount", width: 12 },
      { header: "Conversion %", key: "conversionRate", width: 14 },
      { header: "Doc Payments Received", key: "docPaymentCount", width: 22 },
      { header: "Document Payment Total (₹)", key: "docPaymentTotal", width: 26 },
    ];

    const staffHeaderRow = staffSheet.getRow(1);
    staffHeaderRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
    staffHeaderRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2A3EB1" } };
    staffHeaderRow.alignment = { vertical: "middle", horizontal: "left" };
    staffHeaderRow.height = 20;

    staffRows.forEach((r, i) => {
      staffSheet.addRow({
        rank: i + 1,
        staffName: r.staffName,
        applications: r.applications,
        revenue: r.revenue,
        completedCount: r.completedCount,
        conversionRate: r.applications ? Math.round((r.completedCount / r.applications) * 100) : 0,
        docPaymentCount: r.docPaymentCount,
        docPaymentTotal: r.docPaymentTotal,
      });
    });
    staffSheet.getColumn("revenue").numFmt = "₹#,##0";
    staffSheet.getColumn("docPaymentTotal").numFmt = "₹#,##0";
    staffSheet.getColumn("conversionRate").numFmt = '0"%"';
    staffSheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: staffSheet.columns.length } };

    // ── Application Team + Followup Team sheets ──
    const { applicationBreakdown, followupBreakdown } = buildTeamSummaries(customers);
    const styleHeader = (ws) => {
      const h = ws.getRow(1);
      h.font = { bold: true, color: { argb: "FFFFFFFF" } };
      h.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2A3EB1" } };
      h.alignment = { vertical: "middle", horizontal: "left" };
      h.height = 20;
      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };
    };

    const appSheet = workbook.addWorksheet("Application Team Summary", { views: [{ state: "frozen", ySplit: 1 }] });
    appSheet.columns = [
      { header: "Rank", key: "rank", width: 8 },
      { header: "Employee", key: "name", width: 22 },
      { header: "Applications Taken", key: "taken", width: 18 },
      { header: "In Progress", key: "inProgress", width: 14 },
      { header: "Completed", key: "completed", width: 12 },
      { header: "Completion %", key: "completionRate", width: 14 },
      { header: "Completed Loan Value (₹)", key: "completedValue", width: 24 },
    ];
    applicationBreakdown.forEach((s, i) => appSheet.addRow({ rank: i + 1, ...s }));
    appSheet.getColumn("completedValue").numFmt = "₹#,##0";
    appSheet.getColumn("completionRate").numFmt = '0"%"';
    styleHeader(appSheet);

    const fuSheet = workbook.addWorksheet("Followup Team Summary", { views: [{ state: "frozen", ySplit: 1 }] });
    fuSheet.columns = [
      { header: "Rank", key: "rank", width: 8 },
      { header: "Employee", key: "name", width: 22 },
      { header: "Leads Taken", key: "taken", width: 14 },
      { header: "Pending", key: "pending", width: 14 },
      { header: "Rejected (in Pending)", key: "rejected", width: 20 },
      { header: "Completed (Sanctioned)", key: "sanctioned", width: 22 },
      { header: "Sanction %", key: "sanctionRate", width: 12 },
      { header: "Sanctioned Loan Value (INR)", key: "sanctionedValue", width: 26 },
    ];
    followupBreakdown.forEach((s, i) => fuSheet.addRow({ rank: i + 1, ...s }));
    fuSheet.getColumn("sanctionedValue").numFmt = "₹#,##0";
    fuSheet.getColumn("sanctionRate").numFmt = '0"%"';
    styleHeader(fuSheet);

    const fileName = `loan-process-report-${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error("REPORT EXCEL EXPORT ERROR", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  DRAFTS  (/api/loan-process/drafts...)
//  ⚠ MUST stay ABOVE  router.get("/:id")
// ══════════════════════════════════════════════════════
const DRAFT_TEXT_FIELDS = [
  "customerName", "communicationAddress", "unitAddress", "businessType", "businessSubType",
  "contactNo", "alternateContactNo", "mailId", "bankName", "ifscCode", "fatherName", "fatherOccupation",
  "spouseName", "spouseOccupation",
];
const SCHEME_OK = LoanCustomer.schema.path("scheme").enumValues;
const OPTIONAL_DOCS = ["gasBill", "ebBill"];

const draftFieldsFromBody = (b) => {
  const out = {};
  DRAFT_TEXT_FIELDS.forEach((f) => { out[f] = String(b[f] ?? "").trim(); });
  out.ifscCode = out.ifscCode.toUpperCase();
  out.scheme = SCHEME_OK.includes(b.scheme) ? b.scheme : "";
  out.maritalStatus = MARITAL_OK.includes(b.maritalStatus) ? b.maritalStatus : "";
  out.loanValue = Number(b.loanValue) || 0;
  out.loanDate = b.loanDate && !isNaN(new Date(b.loanDate)) ? new Date(b.loanDate) : new Date();
  return out;
};

const draftUpload = (req, res, next) => {
  uploadDocs(req, res, (err) => {
    if (err) {
      console.error("Draft upload error:", err);
      return res.status(400).json({
        success: false,
        message: err.code === "LIMIT_FILE_SIZE"
          ? "One of the documents is larger than 5MB. Please upload a smaller file."
          : err.message || "File upload failed",
      });
    }
    next();
  });
};

// each telecaller can touch only his own drafts (admin bypass)
const ownDraftOnly = async (req, res, next) => {
  try {
    const draft = await LoanDraft.findById(req.params.id);
    if (!draft) return res.status(404).json({ success: false, message: "Draft not found" });
    if (req.user?.role !== "admin" && String(draft.staffId) !== String(req.user?.id)) {
      return res.status(403).json({ success: false, message: "You can only access your own drafts" });
    }
    req.draft = draft;
    next();
  } catch (err) {
    res.status(404).json({ success: false, message: "Draft not found" });
  }
};

// GET /api/loan-process/drafts → my drafts only
router.get("/drafts", auth, canManageLoanProcess, async (req, res) => {
  try {
    const drafts = await LoanDraft.find({ staffId: req.user.id }).sort({ updatedAt: -1 });
    res.json({ success: true, data: drafts });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/loan-process/drafts → create draft (no validation)
router.post("/drafts", auth, canManageLoanProcess, draftUpload, async (req, res) => {
  try {
    const Employee = require("../models/Employee");
    const staff = await Employee.findById(req.user.id).select("name");

    const documents = {};
    DOC_FIELDS.forEach((f) => {
      const file = req.files?.[f]?.[0];
      if (file) documents[f] = { url: file.path, uploadedAt: new Date() };
    });

    const draft = await LoanDraft.create({
      ...draftFieldsFromBody(req.body),
      staffId: req.user.id,
      staffName: staff?.name || "Unknown",
      documents,
    });
    res.json({ success: true, data: draft });
  } catch (err) {
    console.error("Loan draft create error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT /api/loan-process/drafts/:id → update (new file replaces old, else old stays)
router.put("/drafts/:id", auth, canManageLoanProcess, ownDraftOnly, draftUpload, async (req, res) => {
  try {
    const draft = req.draft;
    draft.set(draftFieldsFromBody(req.body));
    DOC_FIELDS.forEach((f) => {
      const file = req.files?.[f]?.[0];
      if (file) draft.set(`documents.${f}`, { url: file.path, uploadedAt: new Date() });
    });
    await draft.save();
    res.json({ success: true, data: draft });
  } catch (err) {
    console.error("Loan draft update error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/loan-process/drafts/:id
router.delete("/drafts/:id", auth, canManageLoanProcess, ownDraftOnly, async (req, res) => {
  try {
    await LoanDraft.findByIdAndDelete(req.draft._id);
    res.json({ success: true, message: "Draft deleted" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/loan-process/drafts/:id/submit → draft becomes a real LoanCustomer, draft is deleted
router.post("/drafts/:id/submit", auth, canManageLoanProcess, ownDraftOnly, async (req, res) => {
  try {
    const d = req.draft;

    if (!d.customerName || !d.contactNo) {
      return res.status(400).json({ success: false, message: "Customer name and contact number required" });
    }
    const altErrD = altContactError(d.contactNo, d.alternateContactNo);
    if (altErrD) return res.status(400).json({ success: false, message: altErrD });
    if (!MARITAL_OK.includes(d.maritalStatus)) {
      return res.status(400).json({ success: false, message: "Marital status (Married / Unmarried) is required" });
    }
    const missing = DOC_FIELDS.filter((f) => !OPTIONAL_DOCS.includes(f) && !d.documents?.[f]?.url);
    if (missing.length) {
      return res.status(400).json({ success: false, message: `Please upload all required documents (${missing.join(", ")})` });
    }

    const documents = {};
    DOC_FIELDS.forEach((f) => {
      const doc = d.documents?.[f];
      if (doc?.url) documents[f] = { url: doc.url, uploadedAt: doc.uploadedAt || new Date(), status: "uploaded" };
    });

    const customer = await LoanCustomer.create({
      customerName: d.customerName,
      loanDate: d.loanDate || Date.now(),
      communicationAddress: d.communicationAddress,
      unitAddress: d.unitAddress,
      businessType: d.businessType,
      businessSubType: d.businessSubType,
      scheme: d.scheme,
      loanValue: d.loanValue || 0,
      contactNo: d.contactNo,
      alternateContactNo: d.alternateContactNo || "",
      mailId: d.mailId,
      bankName: d.bankName,
      ifscCode: d.ifscCode,
      ...familyFields(d),
      staffId: d.staffId,
      staffName: d.staffName || "Unknown",
      documents,
    });

    await LoanDraft.findByIdAndDelete(d._id);
    await notifyApplicationHeads(customer, req.user.id);

    res.json({ success: true, customer });
  } catch (err) {
    console.error("Loan draft submit error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  GET SINGLE CUSTOMER (full details)
//  GET /api/loan-process/:id
// ══════════════════════════════════════════════════════
router.get("/:id", auth, canAccessLoanProcess, async (req, res) => {
  try {
    const customer = await LoanCustomer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });

    // Telecaller-only → own customer mattum. Application person / admin → ellam.
    if (req.user?.role !== "admin") {
      const Employee = require("../models/Employee");
      const emp = await Employee.findById(req.user.id).select("isLoanProcessHead");
      if (!emp?.isLoanProcessHead && String(customer.staffId) !== String(req.user.id)) {
        return res.status(403).json({ success: false, message: "Not your customer" });
      }
    }
    res.json({ success: true, data: customer });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});
// ══════════════════════════════════════════════════════
//  UPDATE CHECKLIST (tick/untick a process stage)
//  PATCH /api/loan-process/:id/checklist
//  Body: { field: "cibilVerification", value: true, reasonForPending?: "..." }
// ══════════════════════════════════════════════════════
router.patch("/:id/checklist", auth, canManageLoanProcess, ownCustomerOnly, async (req, res) => {
  try {
    const { field, value, reasonForPending, remark, date, amount } = req.body;
    const validFields = [
      "cibilVerification",
      "documentCollection",
      "applicationProcess",
      "quotation",
      "auditorReference",
      "documentPayment",
      "finalisationVerification",
      "finalSubmission",
      "courier",
      "completed",
    ];

    if (!validFields.includes(field)) {
      return res.status(400).json({ success: false, message: "Invalid checklist field" });
    }

    const customer = await LoanCustomer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });

    // ── Lock: once incentive is Paid, these 2 rows (checkbox/remark/date) can't change anymore.
    const INCENTIVE_LINKED_FIELDS = ["applicationProcess", "courier"];
    if (customer.incentive?.eligibility === "Paid" && INCENTIVE_LINKED_FIELDS.includes(field)) {
      const valueChanged = !!value !== !!customer.checklist[field];
      const remarkChanged = remark !== undefined && remark !== (customer.checklistRemarks?.[field] || "");
      const dateChanged =
        date !== undefined &&
        String(date || "") !== (customer.checklistDates?.[field] ? customer.checklistDates[field].toISOString().slice(0, 10) : "");
      if (valueChanged || remarkChanged || dateChanged) {
        return res.status(400).json({
          success: false,
          message: "Incentive already paid for this loan — Online Loan Application / Projection Dispatch can't be changed anymore.",
        });
      }
    }

    // ── Handoff lock: once handed to Followup team, employee can't edit the checklist.
    if (customer.followup?.status && customer.followup.status !== "NONE" && req.user?.role !== "admin") {
      return res.status(400).json({
        success: false,
        message: "This customer is already with the Followup team — checklist is locked.",
      });
    }

    // ── "Completed" can be ticked only after all other 9 stages are done.
    if (field === "completed" && !!value) {
      const OTHER_STAGES = [
        "cibilVerification", "documentCollection", "applicationProcess", "quotation",
        "auditorReference", "documentPayment", "finalisationVerification",
        "finalSubmission", "courier",
      ];
      const pendingStages = OTHER_STAGES.filter((k) => !customer.checklist[k]);
      if (pendingStages.length) {
        return res.status(400).json({
          success: false,
          message: "Complete all the previous stages before marking Completed.",
        });
      }
    }

    // ── Application Number / Courier Slip No is proof — can't tick the box without it.
    let finalValue = !!value;
    if (INCENTIVE_LINKED_FIELDS.includes(field)) {
      const finalRemark = remark !== undefined ? remark : customer.checklistRemarks?.[field] || "";
      if (finalValue && !finalRemark.trim()) {
        const label = field === "applicationProcess" ? "Application Number" : "Courier Slip No";
        return res.status(400).json({
          success: false,
          message: `Enter the ${label} before checking this — it's proof for the incentive.`,
        });
      }
      if (!finalRemark.trim()) finalValue = false; // safety net
    }

    // ── Document Payment: ₹5,000 / ₹10,000, or "ELSEWHERE" (no amount, no incentive) ──
    let externalFlag = !!customer.documentPaymentExternal;
    if (field === "documentPayment") {
      let finalAmount = customer.checklistAmounts?.documentPayment ?? null;

      if (amount !== undefined) {
        if (amount === "ELSEWHERE") {
          externalFlag = true;
          finalAmount = null;
        } else {
          externalFlag = false;
          finalAmount = amount === "" || amount === null ? null : Number(amount);
          if (finalAmount !== null && !DOC_PAYMENT_ALLOWED.includes(finalAmount)) {
            return res.status(400).json({
              success: false,
              message: "Select document payment amount (₹5,000 or ₹10,000)",
            });
          }
        }

        // Incentive already paid → payment mode maatha koodaadhu
        if (customer.incentive?.eligibility === "Paid" && externalFlag !== !!customer.documentPaymentExternal) {
          return res.status(400).json({
            success: false,
            message: "Incentive already paid for this loan — Document Payment can't be changed anymore.",
          });
        }
      }

      if (finalValue && !externalFlag && !DOC_PAYMENT_ALLOWED.includes(Number(finalAmount))) {
        return res.status(400).json({
          success: false,
          message: "Select document payment amount (₹5,000 or ₹10,000), or 'Done elsewhere', before ticking Document Payment.",
        });
      }
    }

    const wasEligible = customer.incentive?.eligibility === "Eligible for Processing";

    customer.checklist[field] = finalValue;
    customer.markModified("checklist");
    if (reasonForPending !== undefined) customer.reasonForPending = reasonForPending;
    if (remark !== undefined) {
      customer.checklistRemarks[field] = remark;
      customer.markModified("checklistRemarks");
    }
    if (date !== undefined) {
      customer.checklistDates[field] = date ? new Date(date) : null;
      customer.markModified("checklistDates");
    }
    if (amount !== undefined && field === "documentPayment") {
      customer.checklistAmounts.documentPayment =
        amount === "" || amount === null || amount === "ELSEWHERE" ? null : Number(amount);
      customer.documentPaymentExternal = externalFlag;
      customer.markModified("checklistAmounts");
    }

    // ── Handoff to Followup team when "completed" is ticked
    let justHandedOver = false;
    if (field === "completed" && finalValue && (!customer.followup || customer.followup.status === "NONE")) {
      customer.followup.status = "PENDING";
      customer.followup.handedOverAt = new Date();
      customer.markModified("followup");
      justHandedOver = true;
    }

    await customer.save(); // pre("save") hook flips customer.incentive.eligibility

    if (justHandedOver) {
      try {
        const Employee = require("../models/Employee");
        const team = await Employee.find({ canManageLoanFollowup: true }).select("_id");
        team.forEach((m) =>
          createNotification({
            recipient_id: String(m._id),
            recipient_role: "employee",
            type: "loan_followup",
            title: "New loan for followup",
            message: `${customer.customerName}'s loan process is completed by ${customer.staffName} — followup needed.`,
            link: "/employee/loan-followup",
          })
        );
      } catch (e) { console.error("Followup notify error:", e.message); }
    }

    const nowEligible = customer.incentive.eligibility === "Eligible for Processing";

    if (!wasEligible && nowEligible) {
      await createNotification({
        recipient_id: String(customer.staffId),
        recipient_role: "employee",
        type: "incentive_review",
        title: "Eligible for loan incentive",
        message: `You're eligible for incentive processing on ${customer.customerName}'s loan — Online Loan Application & Projection Dispatch both done.`,
        link: "/employee/dashboard/loan-process",
        dedupeUnread: true,
      });
      await createNotification({
        recipient_id: null,
        recipient_role: "hr",
        type: "incentive_review",
        title: "Loan incentive pending approval",
        message: `${customer.staffName} completed both activities for ${customer.customerName}'s loan — pending your approval.`,
        link: "/hr/dashboard/incentives/loan-payouts",
        dedupeUnread: true,
      });
    }

    res.json({ success: true, customer });
  } catch (err) {
    console.error("Checklist update error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});


router.get("/incentives/access/accounts-employees", auth, hrOrAdminOnly, async (req, res) => {
  try {
    const Employee = require("../models/Employee");
    const filter = { department: { $regex: "account", $options: "i" } };
    if (req.query.search) filter.name = { $regex: req.query.search, $options: "i" };
    const employees = await Employee.find(filter)
      .select("name email department canApproveLoanIncentive")
      .sort({ name: 1 });
    res.json({ success: true, data: employees });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.patch("/incentives/access/:id", auth, hrOrAdminOnly, async (req, res) => {
  try {
    const Employee = require("../models/Employee");
    const { enabled } = req.body;
    if (enabled) await Employee.updateMany({}, { canApproveLoanIncentive: false });
    const employee = await Employee.findByIdAndUpdate(
      req.params.id,
      { canApproveLoanIncentive: !!enabled },
      { new: true }
    ).select("name email department canApproveLoanIncentive");
    if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
    res.json({ success: true, data: employee });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});


// ══════════════════════════════════════════════════════
//  LOAN INCENTIVE — list loans pending HR approval
//  GET /api/loan-process/incentives/pending
// ══════════════════════════════════════════════════════
router.get("/incentives/pending", auth, canApproveLoanIncentive, async (req, res) => {
  try {

    const customers = await LoanCustomer.find({ "incentive.eligibility": "Eligible for Processing" })
      .select("customerName loanValue staffId staffName incentive checklist checklistAmounts checklistDates checklistRemarks createdAt")
      .sort({ "incentive.eligibleAt": 1 });
    res.json({ success: true, customers });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  LOAN INCENTIVE — list loans already paid (HR/Admin history)
//  GET /api/loan-process/incentives/paid
// ══════════════════════════════════════════════════════
router.get("/incentives/paid", auth, canApproveLoanIncentive, async (req, res) => {
  try {
    const customers = await LoanCustomer.find({ "incentive.eligibility": "Paid" })
      .select("customerName loanValue staffId staffName incentive checklistAmounts checklistDates checklistRemarks createdAt")
      .sort({ "incentive.paidAt": -1 });
    res.json({ success: true, customers });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  LOAN INCENTIVE — my own loans + incentive status
//  GET /api/loan-process/incentives/mine
// ══════════════════════════════════════════════════════
router.get("/incentives/mine", auth, async (req, res) => {
  try {
    if (!req.user?.id) return res.json({ success: true, customers: [] });
    const customers = await LoanCustomer.find({
      staffId: req.user.id,
      "incentive.eligibility": { $in: ["Eligible for Processing", "Paid"] },
    })
      .select("customerName loanValue incentive")
      .sort({ "incentive.eligibleAt": -1 });
    res.json({ success: true, customers });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  LOAN INCENTIVE — Approve & pay (HR/Admin, manual amount)
//  POST /api/loan-process/:id/incentive/approve
//  Body: { amount, remark? }
// ══════════════════════════════════════════════════════
router.post("/:id/incentive/approve", auth, canApproveLoanIncentive, async (req, res) => {
  try {
    // const { amount, remark, paidAt } = req.body;
    // const amt = Number(amount);
    // if (!amt || amt <= 0) {
    //   return res.status(400).json({ success: false, message: "Enter a valid incentive amount" });
    // }

    const { remark, paidAt, docAmount } = req.body;

    // ✅ Optional custom paid date (for backdating old payments that were
    // already given before this module existed). Falls back to now.
    let paidAtDate = new Date();
    if (paidAt) {
      const [y, m, d] = paidAt.split("-").map(Number);
      if (y && m && d) {
        const now = new Date();
        paidAtDate = new Date(y, m - 1, d, now.getHours(), now.getMinutes(), now.getSeconds());
      }
    }

    const customer = await LoanCustomer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });

    if (customer.incentive.eligibility !== "Eligible for Processing") {
      return res.status(400).json({
        success: false,
        message: "This loan isn't in 'Eligible for Processing' state.",
      });
    }

    if (customer.documentPaymentExternal) {
      return res.status(400).json({
        success: false,
        message: "Document Payment was done elsewhere — this loan is not eligible for incentive.",
      });
    }

    // ── Incentive amount = based on Document Payment (server-side) ──
    let docAmt = Number(customer.checklistAmounts?.documentPayment);

    // Amount already employee set pannirundha adhai dhan use pannanum.
    // Missing / invalid na mattum HR kudutha docAmount accept pannanum.
    if (!DOC_PAYMENT_INCENTIVE_MAP[docAmt]) {
      const hrAmt = Number(docAmount);
      if (!DOC_PAYMENT_ALLOWED.includes(hrAmt)) {
        return res.status(400).json({
          success: false,
          message: "Select document payment amount (₹5,000 or ₹10,000) to continue.",
        });
      }
      docAmt = hrAmt;
      customer.checklistAmounts.documentPayment = hrAmt;
      customer.incentive.amountSetByHr = true;
      customer.incentive.amountSetByName = actorNameFor(req);
      customer.incentive.amountSetAt = new Date();
    }
    const amt = DOC_PAYMENT_INCENTIVE_MAP[docAmt];
    if (!customer.checklist?.documentPayment || !amt) {
      return res.status(400).json({
        success: false,
        message: "Document Payment is not ticked for this loan.",
      });
    }

    customer.incentive.eligibility = "Paid";
    customer.incentive.amount = amt;
    customer.incentive.paidAt = paidAtDate;
    customer.incentive.paidBy = mongoose.Types.ObjectId.isValid(req.user?.id)
      ? req.user.id
      : null;
    customer.incentive.paidByName = actorNameFor(req);
    req.user?.role === "hr" ? "HR" :
      req.user?.role === "admin" ? "Admin" :
        req.loanIncentiveEmployee?.name || req.user?.name || "Accounts";
    customer.incentive.paidRemark = remark || "";
    await customer.save();

    createNotification({
      recipient_id: String(customer.staffId),
      recipient_role: "employee",
      type: "incentive_paid",
      title: "Loan incentive paid",
      message: `₹${amt} incentive paid for ${customer.customerName}'s loan.`,
      link: "/employee/dashboard/loan-process",
    });

    res.json({ success: true, customer });
  } catch (err) {
    console.error("Incentive approve error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  LOAN INCENTIVE — Edit paid date (fix a wrong date after approval)
//  PATCH /api/loan-process/:id/incentive/paid-date
//  Body: { paidAt }  (required, "YYYY-MM-DD")
// ══════════════════════════════════════════════════════
router.patch("/:id/incentive/paid-date", auth, canApproveLoanIncentive, async (req, res) => {
  try {
    const { paidAt } = req.body;
    if (!paidAt) return res.status(400).json({ success: false, message: "paidAt is required" });

    const customer = await LoanCustomer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });

    if (customer.incentive.eligibility !== "Paid") {
      return res.status(400).json({ success: false, message: "This loan hasn't been paid yet." });
    }

    const [y, m, d] = paidAt.split("-").map(Number);
    if (!y || !m || !d) return res.status(400).json({ success: false, message: "Invalid date" });

    const existing = customer.incentive.paidAt || new Date();
    customer.incentive.paidAt = new Date(y, m - 1, d, existing.getHours(), existing.getMinutes(), existing.getSeconds());
    await customer.save();

    res.json({ success: true, customer });
  } catch (err) {
    console.error("Incentive paid-date edit error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});


// ══════════════════════════════════════════════════════
//  LOAN INCENTIVE — Reject (record stays, incentive marked Rejected)
//  POST /api/loan-process/:id/incentive/reject
//  Body: { remark }  (required)
// ══════════════════════════════════════════════════════
router.post("/:id/incentive/reject", auth, canApproveLoanIncentive, async (req, res) => {
  try {
    const { remark } = req.body;
    if (!remark || !remark.trim()) {
      return res.status(400).json({ success: false, message: "Remark is required to reject" });
    }

    const customer = await LoanCustomer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });

    if (customer.incentive.eligibility !== "Eligible for Processing") {
      return res.status(400).json({
        success: false,
        message: "This loan isn't in 'Eligible for Processing' state.",
      });
    }

    customer.incentive.eligibility = "Rejected";
    customer.incentive.rejectedAt = new Date();
    customer.incentive.rejectedBy = mongoose.Types.ObjectId.isValid(req.user?.id) ? req.user.id : null;
    customer.incentive.rejectedByName = actorNameFor(req);
    req.user?.role === "hr" ? "HR" :
      req.user?.role === "admin" ? "Admin" :
        req.loanIncentiveEmployee?.name || req.user?.name || "Accounts";
    customer.incentive.rejectedRemark = remark.trim();
    await customer.save();

    createNotification({
      recipient_id: String(customer.staffId),
      recipient_role: "employee",
      type: "incentive_rejected",
      title: "Loan incentive rejected",
      message: `Incentive for ${customer.customerName}'s loan was rejected: ${remark.trim()}`,
      link: "/employee/dashboard/loan-process",
    });

    res.json({ success: true, customer });
  } catch (err) {
    console.error("Incentive reject error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  LOAN INCENTIVE — Remove from queue (record + documents stay untouched)
//  POST /api/loan-process/:id/incentive/remove
//  Body: { remark }  (required)
// ══════════════════════════════════════════════════════
router.post("/:id/incentive/remove", auth, canApproveLoanIncentive, async (req, res) => {
  try {
    const { remark } = req.body;
    if (!remark || !remark.trim()) {
      return res.status(400).json({ success: false, message: "Remark is required to remove" });
    }

    const customer = await LoanCustomer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });

    if (customer.incentive.eligibility !== "Eligible for Processing") {
      return res.status(400).json({
        success: false,
        message: "This loan isn't in 'Eligible for Processing' state.",
      });
    }

    customer.incentive.eligibility = "Removed";
    customer.incentive.removedAt = new Date();
    customer.incentive.removedBy = mongoose.Types.ObjectId.isValid(req.user?.id) ? req.user.id : null;
    customer.incentive.removedByName = actorNameFor(req);
    req.user?.role === "hr" ? "HR" :
      req.user?.role === "admin" ? "Admin" :
        req.loanIncentiveEmployee?.name || req.user?.name || "Accounts";
    customer.incentive.removedRemark = remark.trim();
    await customer.save();

    createNotification({
      recipient_id: String(customer.staffId),
      recipient_role: "employee",
      type: "incentive_removed",
      title: "Loan incentive not available",
      message: `Incentive for ${customer.customerName}'s loan is no longer available: ${remark.trim()}`,
      link: "/employee/dashboard/loan-process",
    });

    res.json({ success: true, customer });
  } catch (err) {
    console.error("Incentive remove error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  RE-UPLOAD / UPDATE A SINGLE DOCUMENT
//  PATCH /api/loan-process/:id/documents
//  multipart form-data, field name = doc key (e.g. "aadharCard")
// ══════════════════════════════════════════════════════
router.patch("/:id/documents", auth, canManageLoanProcess, ownCustomerOnly, uploadDocs, async (req, res) => {
  try {
    const customer = await LoanCustomer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });

    DOC_FIELDS.forEach((field) => {
      if (req.files && req.files[field] && req.files[field][0]) {
        customer.documents[field] = {
          url: req.files[field][0].path,
          uploadedAt: new Date(),
          status: "uploaded",
        };
      }
    });

    await customer.save();
    res.json({ success: true, customer });
  } catch (err) {
    console.error("Document update error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  UPDATE BASIC DETAILS (Tab 1 edit, no file)
//  PUT /api/loan-process/:id
// ══════════════════════════════════════════════════════
router.put("/:id", auth, canManageLoanProcess, ownCustomerOnly, async (req, res) => {
  try {
    const {
      customerName,
      loanDate,

      communicationAddress,
      unitAddress,
      businessType,
      businessSubType,
      scheme,
      loanValue,
      contactNo,
      alternateContactNo,
      mailId,
      bankName,
      ifscCode,
    } = req.body;

    const altErrU = altContactError(contactNo, alternateContactNo);
    if (altErrU) return res.status(400).json({ success: false, message: altErrU });

    if (!MARITAL_OK.includes(req.body.maritalStatus)) {
      return res.status(400).json({ success: false, message: "Marital status (Married / Unmarried) is required" });
    }

    const customer = await LoanCustomer.findByIdAndUpdate(
      req.params.id,
      {
        customerName,
        loanDate: loanDate ? new Date(loanDate) : undefined,

        communicationAddress,
        unitAddress,
        businessType,
        businessSubType,
        scheme,
        loanValue: Number(loanValue) || 0,
        contactNo,
        alternateContactNo: String(alternateContactNo || "").trim(),
        mailId,
        bankName,
        ifscCode,
        ...familyFields(req.body),
      },
      { new: true }
    );

    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
    res.json({ success: true, customer });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  DELETE CUSTOMER
//  DELETE /api/loan-process/:id
// ══════════════════════════════════════════════════════
router.delete("/:id", auth, canManageLoanProcess, ownCustomerOnly, async (req, res) => {
  try {
    const deleted = await LoanCustomer.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, message: "Customer not found" });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  APPLICATION PERSON — take / release / complete
// ══════════════════════════════════════════════════════
const isApplicationPerson = async (req, res, next) => {
  try {
    const Employee = require("../models/Employee");
    const emp = await Employee.findById(req.user?.id).select("name isLoanProcessHead");
    if (!emp?.isLoanProcessHead) {
      return res.status(403).json({ success: false, message: "You don't have Application access" });
    }
    req.appEmp = emp;
    next();
  } catch (err) {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

// POST /api/loan-process/:id/application/claim
router.post("/:id/application/claim", auth, isApplicationPerson, async (req, res) => {
  try {
    const emp = req.appEmp;
    const claimed = await LoanCustomer.findOneAndUpdate(
      { _id: req.params.id, "application.status": { $ne: "COMPLETED" }, "application.assignedTo.employeeId": null },
      {
        $set: {
          "application.assignedTo.employeeId": emp._id,
          "application.assignedTo.name": emp.name,
          "application.assignedTo.assignedAt": new Date(),
        },
      },
      { new: true }
    );
    if (!claimed) {
      const c = await LoanCustomer.findById(req.params.id).select("application");
      if (!c) return res.status(404).json({ success: false, message: "Customer not found" });
      if (c.application?.assignedTo?.employeeId) {
        return res.status(409).json({ success: false, message: `Already taken by ${c.application.assignedTo.name}.` });
      }
      return res.status(400).json({ success: false, message: "This application is already completed." });
    }
    res.json({ success: true, customer: claimed });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/loan-process/:id/application/release
router.post("/:id/application/release", auth, isApplicationPerson, async (req, res) => {
  try {
    const released = await LoanCustomer.findOneAndUpdate(
      { _id: req.params.id, "application.status": { $ne: "COMPLETED" }, "application.assignedTo.employeeId": req.appEmp._id },
      { $set: { "application.assignedTo": { employeeId: null, name: "", assignedAt: null } } },
      { new: true }
    );
    if (!released) return res.status(403).json({ success: false, message: "You can release only your own pending application." });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/loan-process/:id/application/reapply   Body: { date, reason }
router.post("/:id/application/reapply", auth, isApplicationPerson, async (req, res) => {
  try {
    const reason = String(req.body.reason || "").trim();
    if (!reason) return res.status(400).json({ success: false, message: "Reason is required" });
    if (reason.length > 300) return res.status(400).json({ success: false, message: "Reason is too long (max 300 characters)" });

    const when = req.body.date ? new Date(req.body.date) : new Date();
    if (isNaN(when.getTime())) return res.status(400).json({ success: false, message: "Invalid date" });
    if (when.getTime() > Date.now()) return res.status(400).json({ success: false, message: "Future date is not allowed" });

    const emp = req.appEmp;
    const updated = await LoanCustomer.findOneAndUpdate(
      { _id: req.params.id, "application.status": "COMPLETED" },
      {
        $inc: { "application.reapplication.count": 1 },
        $set: {
          "application.reapplication.lastAt": when,
          "application.reapplication.lastByName": emp.name,
          "application.reapplication.lastReason": reason,
        },
        $push: {
          "application.reapplication.history": { at: when, reason, byId: emp._id, byName: emp.name, markedAt: new Date() },
        },
      },
      { new: true }
    );
    if (!updated) return res.status(400).json({ success: false, message: "Only COMPLETED applications can be marked as reapplication." });
    res.json({ success: true, customer: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/loan-process/:id/application/reapply/:historyId   (thappa mark pannadha undo — mark pannavar mattum)
router.delete("/:id/application/reapply/:historyId", auth, isApplicationPerson, async (req, res) => {
  try {
    const c = await LoanCustomer.findById(req.params.id).select("application.reapplication");
    if (!c) return res.status(404).json({ success: false, message: "Customer not found" });
    const h = c.application?.reapplication?.history?.id(req.params.historyId);
    if (!h) return res.status(404).json({ success: false, message: "Reapplication entry not found" });
    if (String(h.byId || "") !== String(req.appEmp._id)) {
      return res.status(403).json({ success: false, message: "You can undo only your own reapplication mark." });
    }

    await LoanCustomer.updateOne({ _id: req.params.id }, { $pull: { "application.reapplication.history": { _id: h._id } } });

    // count + last* thirumba calculate
    const fresh = await LoanCustomer.findById(req.params.id).select("application.reapplication");
    const hist = [...(fresh.application?.reapplication?.history || [])].sort((a, b) => new Date(a.at) - new Date(b.at));
    const last = hist[hist.length - 1];
    await LoanCustomer.updateOne(
      { _id: req.params.id },
      {
        $set: {
          "application.reapplication.count": hist.length,
          "application.reapplication.lastAt": last ? last.at : null,
          "application.reapplication.lastByName": last ? last.byName : "",
          "application.reapplication.lastReason": last ? last.reason : "",
        },
      }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/loan-process/:id/application/complete   Body: { date: "YYYY-MM-DD" }
router.patch("/:id/application/complete", auth, isApplicationPerson, async (req, res) => {
  try {
    const when = req.body.date ? new Date(req.body.date) : new Date();
    if (isNaN(when.getTime())) return res.status(400).json({ success: false, message: "Invalid date" });
    if (when.getTime() > Date.now()) return res.status(400).json({ success: false, message: "Future date is not allowed" });

    const done = await LoanCustomer.findOneAndUpdate(
      { _id: req.params.id, "application.status": { $ne: "COMPLETED" }, "application.assignedTo.employeeId": req.appEmp._id },
      { $set: { "application.status": "COMPLETED", "application.completedAt": when } },
      { new: true }
    );
    if (!done) return res.status(403).json({ success: false, message: "Take this application first (or it's already completed)." });
    res.json({ success: true, customer: done });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;