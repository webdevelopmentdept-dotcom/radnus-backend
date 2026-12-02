// ─────────────────────────────────────────────────────────────────────────────
// Internal Complaint module  (separate from the IT "Raise Ticket" module)
//
//  Employee   : POST /            file a complaint (name optional → anonymous)
//               GET  /mine        own complaints (status + public timeline only)
//               GET  /mine/:id
//               POST /mine/:id/withdraw
//  Admin + Committee (HR is blocked):
//               GET  /manage, /manage/stats(admin), /manage/:id
//               PATCH /manage/:id/status | /assign(admin)
//               POST /manage/:id/notes
//               POST /mine/:id/messages (reporter ↔ team thread)
//               POST /manage/:id/messages
//  Admin only : /committee/members CRUD, /access-log, /manage/:id/access-log
//  Any login  : GET /committee/me, GET /employees/search
// ─────────────────────────────────────────────────────────────────────────────
const router = require("express").Router();
const mongoose = require("mongoose");
const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");

const cloudinary = require("../config/cloudinary");
const auth = require("../middleware/auth");
const adminOnly = require("../middleware/adminOnly");
const complaintAccess = require("../middleware/complaintAccess");

const Complaint = require("../models/Complaint");
const ComplaintCommittee = require("../models/ComplaintCommittee");
const Employee = require("../models/Employee");
const Counter = require("../models/Counter");
const ComplaintAccessLog = require("../models/ComplaintAccessLog");
const { createNotification } = require("../helpers/notificationHelper");
const { notifyAdmin } = require("../helpers/adminNotify");
const ExcelJS = require("exceljs");
const ComplaintSettings = require("../models/ComplaintSettings");
const { getSettings, clearSettingsCache } = require("../helpers/complaintSettings");

const { STATUSES, CATEGORIES, SEVERITIES } = Complaint;
const OK_EMP_STATUS = ["approved", "active"];
const COMMITTEE_BLOCKED = new Set(["closed", "rejected", "withdrawn", "reopened"]);
const LABEL = {
    submitted: "Submitted", under_review: "Under Review", inquiry: "Inquiry",
    action_taken: "Action Taken", closed: "Closed", rejected: "Rejected",
    escalated: "Escalated", withdrawn: "Withdrawn", reopened: "Reopened",
};

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isOid = (v) => mongoose.isValidObjectId(v);
const fail = (res, code, message) => res.status(code).json({ success: false, message });
const serverErr = (res, e) => { console.error("complaint:", e); fail(res, 500, e.message); };

const employeeOnly = (req, res, next) =>
    !req.user.role && isOid(req.user.id) ? next() : fail(res, 403, "EMPLOYEE_ONLY");

// ── Evidence upload (private / authenticated Cloudinary assets) ──────────────
const ALLOWED = [
    "image/jpeg", "image/png", "image/webp", "application/pdf",
    "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/wav", "audio/webm", "audio/ogg",
    "video/mp4", "video/webm", "video/quicktime",
];
const resTypeOf = (m = "") =>
    m.startsWith("video/") || m.startsWith("audio/") ? "video" : "image"; // pdf + images → "image"

const storage = new CloudinaryStorage({
    cloudinary,
    params: async (req, file) => ({
        folder: "complaints",
        resource_type: resTypeOf(file.mimetype),
        // type: "authenticated", // not publicly reachable without a signed url
        type: "authenticated", // not publicly reachable without a signed url
        // strip EXIF / GPS / device info from images (anonymous reporter safety)
        ...(file.mimetype.startsWith("image/") ? { transformation: [{ flags: "strip_profile" }] } : {}),
        public_id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    }),
});
const upload = multer({
    storage,
    limits: { fileSize: 15 * 1024 * 1024, files: 5 },
    fileFilter: (req, file, cb) =>
        ALLOWED.includes(file.mimetype) ? cb(null, true) : cb(new Error("File type not allowed: " + file.mimetype)),
});
const uploadMw = (req, res, next) =>
    upload.array("evidence", 5)(req, res, (err) => (err ? fail(res, 400, err.message) : next()));

const kindOf = (m = "") =>
    m.startsWith("image/") ? "image" : m.startsWith("video/") ? "video" : m.startsWith("audio/") ? "audio" : "pdf";

const evidenceOut = (e) => ({
    _id: e._id,
    originalName: e.originalName,
    mime: e.mime,
    size: e.size,
    kind: kindOf(e.mime),
    url: cloudinary.url(e.publicId, {
        resource_type: e.resourceType || "image",
        type: "authenticated",
        sign_url: true,
        secure: true,
        format: e.format || undefined,
    }),
});

// ── helpers ──────────────────────────────────────────────────────────────────
async function nextComplaintNo() {
    const year = new Date().getFullYear();
    const c = await Counter.findOneAndUpdate(
        { name: `complaint-${year}` },
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
    );
    return `CMP-${year}-${String(c.seq).padStart(4, "0")}`;
}

const reporterIdOf = async (complaintId) => {
    const c = await Complaint.findById(complaintId).select("+reporter.employee").lean();
    return c?.reporter?.employee ? String(c.reporter.employee) : null;
};

// Notifications NEVER carry complaint details (push + notification routes are not strongly protected)
const notifyEmployee = (employeeId, type, title, message, link) =>
    createNotification({ recipient_id: String(employeeId), recipient_role: "employee", type, title, message, link });

const actorOf = (req) =>
    req.cAccess.role === "admin"
        ? { role: "admin", name: "Admin" }
        : { role: "committee", name: req.cAccess.name || "Committee member" };

// who looked at / touched which complaint (admin can review it). Never blocks a request.
const logAccess = async (req, c, action) => {
    try {
        const a = req.cAccess ? actorOf(req) : { role: "admin", name: "Admin" };
        if (action === "viewed") {
            const recent = await ComplaintAccessLog.findOne({
                complaint: c._id, action, actorName: a.name, actorRole: a.role,
                at: { $gte: new Date(Date.now() - 10 * 60 * 1000) },
            }).lean();
            if (recent) return;
        }
        await ComplaintAccessLog.create({ complaint: c._id, complaintNo: c.complaintNo, action, actorRole: a.role, actorName: a.name });
    } catch (e) { console.error("logAccess:", e.message); }
};

// what a committee member / admin is allowed to look at
const scopeOf = (req) =>
    req.cAccess.role === "admin"
        ? {}
        : {
            assignedTo: req.cAccess.memberId,
            "accused.employee": { $ne: req.cAccess.employeeId }, // conflict of interest
            "reporter.employee": { $ne: req.cAccess.employeeId },
        };

const reporterLabel = (r = {}) => (r.disclosed ? { disclosed: true, name: r.name, employeeCode: r.employeeCode, department: r.department } : { disclosed: false });

const manageShape = (c) => ({
    _id: c._id,
    complaintNo: c.complaintNo,
    category: c.category,
    severity: c.severity,
    status: c.status,
    reporter: reporterLabel(c.reporter),
    accused: c.accused,
    description: c.description,
    incidentDate: c.incidentDate,
    location: c.location,
    witnesses: c.witnesses,
    evidence: (c.evidence || []).map(evidenceOut),
    assignedTo: c.assignedTo,
    notes: c.notes,
    timeline: c.timeline,
    messages: (c.messages || []).map((m) => ({ from: m.from, text: m.text, byName: m.byName, at: m.at })),
    resolution: c.resolution,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
});

// ═════════════════════════════════════════════════════════════════════════════
//  SHARED LOOKUPS
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/complaints/employees/search?q=ra   (accused picker / committee picker)
router.get("/employees/search", auth, async (req, res) => {
    try {
        if (req.user.role === "hr") return fail(res, 403, "NOT_ALLOWED");
        const q = String(req.query.q || "").trim();
        if (q.length < 2) return res.json({ success: true, data: [] });
        const rx = new RegExp(esc(q), "i");
        const filter = { status: { $in: OK_EMP_STATUS }, $or: [{ name: rx }, { employeeId: rx }] };
        if (!req.user.role && isOid(req.user.id)) filter._id = { $ne: req.user.id };
        const data = await Employee.find(filter).select("name employeeId department designation").limit(15).lean();
        res.json({ success: true, data });
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/committee/me   → drives the sidebar link
router.get("/committee/me", auth, async (req, res) => {
    try {
        if (req.user.role || !isOid(req.user.id)) return res.json({ success: true, isMember: false });
        const m = await ComplaintCommittee.findOne({ employee: req.user.id, active: true }).lean();
        res.json({ success: true, isMember: !!m, role: m?.role || null });
    } catch (e) { serverErr(res, e); }
});

// ═════════════════════════════════════════════════════════════════════════════
//  EMPLOYEE SIDE
// ═════════════════════════════════════════════════════════════════════════════

// POST /api/complaints   (multipart/form-data)
router.post("/", auth, employeeOnly, uploadMw, async (req, res) => {
    try {
        const me = await Employee.findById(req.user.id).select("name employeeId department status").lean();
        if (!me || !OK_EMP_STATUS.includes(me.status)) return fail(res, 403, "Only active employees can raise a complaint");

        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recent = await Complaint.countDocuments({ "reporter.employee": me._id, createdAt: { $gte: since } });
        if (recent >= 5) return fail(res, 429, "Daily complaint limit reached. Please try again tomorrow.");

        const b = req.body || {};
        const category = String(b.category || "");
        const description = String(b.description || "").trim();
        if (!CATEGORIES.includes(category)) return fail(res, 400, "Please choose a valid category");
        if (description.length < 20) return fail(res, 400, "Please describe what happened (at least 20 characters)");

        // accused → JSON string: [{ employeeId?, name?, department? }]
        let rawAccused = [];
        try { rawAccused = JSON.parse(b.accused || "[]"); } catch { return fail(res, 400, "Invalid accused list"); }
        if (!Array.isArray(rawAccused) || rawAccused.length === 0) return fail(res, 400, "Add at least one person the complaint is about");
        if (rawAccused.length > 10) return fail(res, 400, "Maximum 10 people allowed");

        const accused = [];
        for (const a of rawAccused) {
            if (a?.employeeId && isOid(a.employeeId)) {
                const e = await Employee.findById(a.employeeId).select("name department designation").lean();
                if (e) { accused.push({ employee: e._id, name: e.name, department: e.department || "", designation: e.designation || "" }); continue; }
            }
            const name = String(a?.name || "").trim().slice(0, 100);
            if (name) accused.push({ employee: null, name, department: String(a?.department || "").trim().slice(0, 100), designation: "" });
        }
        if (!accused.length) return fail(res, 400, "Add at least one person the complaint is about");

        // identity: name filled → disclosed to admin + committee. blank → anonymous (complaint number only)
        const typedName = String(b.reporterName || "").trim().slice(0, 100);
        const disclosed = !!typedName;

        const evidence = (req.files || []).map((f) => ({
            publicId: f.filename,
            resourceType: resTypeOf(f.mimetype),
            format: (f.originalname.split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]/g, ""),
            originalName: f.originalname,
            mime: f.mimetype,
            size: f.size,
        }));

        const complaintNo = await nextComplaintNo();


        // auto-assign to every ACTIVE committee member, except anyone named in the complaint (conflict of interest)
        const accusedIds = new Set(accused.filter((a) => a.employee).map((a) => String(a.employee)));
        const committee = await ComplaintCommittee.find({ active: true }).select("employee name").lean();
        const eligible = committee.filter((m) => !accusedIds.has(String(m.employee)));
        const c = await Complaint.create({
            complaintNo,
            reporter: {
                employee: me._id,
                disclosed,
                name: disclosed ? typedName : "",
                employeeCode: disclosed ? me.employeeId || "" : "",
                department: disclosed ? me.department || "" : "",
            },
            accused,
            category,
            description,
            incidentDate: b.incidentDate ? new Date(b.incidentDate) : null,
            location: String(b.location || "").trim().slice(0, 200),
            witnesses: String(b.witnesses || "").trim().slice(0, 500),
            assignedTo: eligible.map((m) => m._id),
            evidence,
            timeline: [{
                status: "submitted", action: "Complaint submitted", visibleToReporter: true,
                byRole: "reporter", byName: disclosed ? typedName : "Reporter",
            }],
        });

        notifyAdmin({
            type: "complaint_new",
            title: "New complaint received",
            message: `Complaint ${complaintNo} (${category.replace(/_/g, " ")}) needs review.`,
            link: "/admin/complaints",
        });
        eligible.forEach((m) => {
            if (String(m.employee) === String(me._id)) return; // the reporter is never notified about their own complaint
            notifyEmployee(m.employee, "complaint_assigned", "New complaint received",
                `Complaint ${complaintNo} needs committee review.`, "/employee/complaint-committee");
        });

        notifyEmployee(me._id, "complaint_status", "Complaint received",
            `Your complaint ${complaintNo} has been received. Keep this number for reference.`, "/employee/complaints");

        res.status(201).json({ success: true, complaintNo, id: c._id });
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/mine
router.get("/mine", auth, employeeOnly, async (req, res) => {
    try {
        const data = await Complaint.find({ "reporter.employee": req.user.id })
            .select("complaintNo category status createdAt updatedAt")
            .sort({ createdAt: -1 }).lean();
        res.json({ success: true, data });
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/mine/:id   (no internal notes, no internal timeline entries)
router.get("/mine/:id", auth, employeeOnly, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const c = await Complaint.findOne({ _id: req.params.id, "reporter.employee": req.user.id }).lean();
        if (!c) return fail(res, 404, "Not found");
        res.json({
            success: true,
            data: {
                _id: c._id, complaintNo: c.complaintNo, category: c.category, status: c.status,
                description: c.description, incidentDate: c.incidentDate, location: c.location,
                accused: (c.accused || []).map((a) => ({ name: a.name, department: a.department })),
                evidence: (c.evidence || []).map(evidenceOut),
                identityShared: !!c.reporter?.disclosed,
                messages: (c.messages || []).map((m) => ({ from: m.from === "reporter" ? "you" : "team", text: m.text, at: m.at })),
                canMessage: !["closed", "rejected", "withdrawn"].includes(c.status),
                timeline: (c.timeline || []).filter((t) => t.visibleToReporter)
                    .map((t) => ({ action: t.action, message: t.message, status: t.status, at: t.at })),
                createdAt: c.createdAt, updatedAt: c.updatedAt,
                canWithdraw: !["closed", "rejected", "withdrawn", "action_taken"].includes(c.status),
            },
        });
    } catch (e) { serverErr(res, e); }
});

// POST /api/complaints/mine/:id/withdraw
router.post("/mine/:id/withdraw", auth, employeeOnly, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const c = await Complaint.findOne({ _id: req.params.id, "reporter.employee": req.user.id });
        if (!c) return fail(res, 404, "Not found");
        if (["closed", "rejected", "withdrawn", "action_taken"].includes(c.status)) return fail(res, 400, "This complaint can no longer be withdrawn");
        c.status = "withdrawn";
        c.closedAt = new Date();
        c.timeline.push({ status: "withdrawn", action: "Withdrawn by reporter", visibleToReporter: true, byRole: "reporter", byName: "Reporter" });
        await c.save();
        notifyAdmin({ type: "complaint_status", title: "Complaint withdrawn", message: `Complaint ${c.complaintNo} was withdrawn by the reporter.`, link: "/admin/complaints" });
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

// ═════════════════════════════════════════════════════════════════════════════
//  ADMIN + COMMITTEE
// ═════════════════════════════════════════════════════════════════════════════



// ═════════════════════════════════════════════════════════════════════════════
//  SLA SETTINGS · ANALYTICS · EXCEL EXPORT   (admin only)
//  None of these reads or returns reporter.employee. Anonymous stays anonymous.
// ═════════════════════════════════════════════════════════════════════════════
const SLA_OPEN = ["submitted", "under_review", "inquiry", "escalated", "reopened"];
const IST = "Asia/Kolkata";

// "YYYY-MM-DD" → Date at start / end of that day in IST
const istDay = (s, end) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return null;
    const d = new Date(`${s}T${end ? "23:59:59.999" : "00:00:00.000"}+05:30`);
    return isNaN(d) ? null : d;
};
const dateRangeOf = (q = {}) => {
    const from = istDay(q.from, false), to = istDay(q.to, true);
    if (!from && !to) return null;
    const r = {};
    if (from) r.$gte = from;
    if (to) r.$lte = to;
    return r;
};
const intIn = (v, min, max) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
};
const fillMonths = (rows) => {
    if (!rows.length) return [];
    const map = new Map(rows.map((x) => [x._id, x.n]));
    let [y, m] = rows[0]._id.split("-").map(Number);
    const [ey, em] = rows[rows.length - 1]._id.split("-").map(Number);
    const out = [];
    while (y < ey || (y === ey && m <= em)) {
        const k = `${y}-${String(m).padStart(2, "0")}`;
        out.push({ month: k, n: map.get(k) || 0 });
        m++; if (m > 12) { m = 1; y++; }
    }
    return out;
};
const niceCat = (s = "") => s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

// GET /api/complaints/settings
router.get("/settings", auth, adminOnly, async (req, res) => {
    try { res.json({ success: true, data: await getSettings() }); }
    catch (e) { serverErr(res, e); }
});

// PUT /api/complaints/settings   { ackHours, warnDays, closeDays, staleDays }
router.put("/settings", auth, adminOnly, async (req, res) => {
    try {
        const b = req.body || {};
        const ackHours = intIn(b.ackHours, 1, 168);
        const warnDays = intIn(b.warnDays, 1, 364);
        const closeDays = intIn(b.closeDays, 2, 365);
        const staleDays = intIn(b.staleDays, 1, 60);
        if ([ackHours, warnDays, closeDays, staleDays].some((v) => v === null)) {
            return fail(res, 400, "Enter whole numbers: acknowledge 1–168 hours, warning 1–364 days, close 2–365 days, no-update 1–60 days");
        }
        if (warnDays >= closeDays) return fail(res, 400, "Warning days must be less than close days");

        await ComplaintSettings.findOneAndUpdate(
            { key: "default" }, { ackHours, warnDays, closeDays, staleDays },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        clearSettingsCache();
        await ComplaintAccessLog.create({
            complaintNo: "—", actorRole: "admin", actorName: "Admin",
            action: `changed SLA settings (acknowledge ${ackHours}h, warning ${warnDays}d, close ${closeDays}d, no-update ${staleDays}d)`,
        });
        res.json({ success: true, data: { ackHours, warnDays, closeDays, staleDays } });
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get("/analytics", auth, adminOnly, async (req, res) => {
    try {
        const cfg = await getSettings();
        const now = Date.now();
        const range = dateRangeOf(req.query);
        const match = range ? { createdAt: range } : {};
        const ackDate = new Date(now - cfg.ackHours * 3600000);
        const closeDate = new Date(now - cfg.closeDays * 86400000);
        const warnDate = new Date(now - cfg.warnDays * 86400000);
        const closeMs = cfg.closeDays * 86400000;
        const closedLate = { status: "closed", closedAt: { $ne: null }, $expr: { $gt: [{ $subtract: ["$closedAt", "$createdAt"] }, closeMs] } };

        const [r] = await Complaint.aggregate([
            { $match: match },
            {
                $facet: {
                    total: [{ $count: "n" }],
                    byStatus: [{ $group: { _id: "$status", n: { $sum: 1 } } }],
                    byCategory: [{ $group: { _id: "$category", n: { $sum: 1 } } }],
                    bySeverity: [{ $group: { _id: "$severity", n: { $sum: 1 } } }],
                    // accused department (a complaint counts once per department)
                    byDepartment: [
                        {
                            $addFields: {
                                depts: {
                                    $setUnion: [{
                                        $map: {
                                            input: "$accused", as: "a",
                                            in: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$$a.department", ""] } }, 0] }, "$$a.department", "Unknown"] },
                                        },
                                    }],
                                },
                            },
                        },
                        { $unwind: "$depts" },
                        { $group: { _id: "$depts", n: { $sum: 1 } } },
                        { $sort: { n: -1 } },
                        { $limit: 15 },
                    ],
                    byMonth: [
                        ...(range ? [] : [{ $match: { createdAt: { $gte: new Date(now - 366 * 86400000) } } }]),
                        { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: IST } }, n: { $sum: 1 } } },
                        { $sort: { _id: 1 } },
                    ],
                    resolution: [
                        { $match: { status: "closed", closedAt: { $ne: null } } },
                        { $group: { _id: null, avgDays: { $avg: { $divide: [{ $subtract: ["$closedAt", "$createdAt"] }, 86400000] } }, n: { $sum: 1 } } },
                    ],
                    ackWaiting: [{ $match: { status: "submitted", createdAt: { $lt: ackDate } } }, { $count: "n" }],
                    openOverdue: [{ $match: { status: { $in: SLA_OPEN }, createdAt: { $lt: closeDate } } }, { $count: "n" }],
                    openNearing: [{ $match: { status: { $in: SLA_OPEN }, createdAt: { $lt: warnDate, $gte: closeDate } } }, { $count: "n" }],
                    closedLate: [{ $match: closedLate }, { $count: "n" }],
                    breached: [
                        {
                            $match: {
                                $or: [
                                    { status: "submitted", createdAt: { $lt: ackDate } },
                                    { status: { $in: SLA_OPEN }, createdAt: { $lt: closeDate } },
                                    closedLate,
                                ],
                            },
                        },
                        { $count: "n" },
                    ],
                },
            },
        ]);

        const n = (a) => a?.[0]?.n || 0;
        const toMap = (a) => Object.fromEntries((a || []).map((x) => [x._id, x.n]));
        res.json({
            success: true,
            settings: cfg,
            total: n(r.total),
            byStatus: toMap(r.byStatus),
            byCategory: toMap(r.byCategory),
            bySeverity: toMap(r.bySeverity),
            byDepartment: (r.byDepartment || []).map((x) => ({ name: x._id, n: x.n })),
            byMonth: fillMonths(r.byMonth || []),
            resolvedCount: r.resolution?.[0]?.n || 0,
            avgResolutionDays: r.resolution?.[0] ? Math.round(r.resolution[0].avgDays * 10) / 10 : null,
            sla: {
                ackWaiting: n(r.ackWaiting), openOverdue: n(r.openOverdue), openNearing: n(r.openNearing),
                closedLate: n(r.closedLate), breachedTotal: n(r.breached),
            },
        });
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/export?status=&category=&severity=&q=&from=&to=   → .xlsx
// Reporter column shows "Anonymous" unless the reporter chose to disclose their name.
// Description / notes / messages / evidence are deliberately NOT exported.
router.get("/export", auth, adminOnly, async (req, res) => {
    try {
        const cfg = await getSettings();
        const { status, category, severity, q } = req.query;
        const filter = {};
        if (STATUSES.includes(status)) filter.status = status;
        if (CATEGORIES.includes(category)) filter.category = category;
        if (SEVERITIES.includes(severity)) filter.severity = severity;
        const range = dateRangeOf(req.query);
        if (range) filter.createdAt = range;
        if (q && String(q).trim()) {
            const rx = new RegExp(esc(String(q).trim()), "i");
            filter.$or = [{ complaintNo: rx }, { "accused.name": rx }, { "reporter.name": rx }];
        }

        const LIMIT = 5000;
        // explicit child paths only → the hidden reporter.employee can never come along
        const rows = await Complaint.find(filter)
            .select("complaintNo category severity status createdAt closedAt assignedTo accused reporter.disclosed reporter.name reporter.employeeCode reporter.department")
            .sort({ createdAt: -1 }).limit(LIMIT).lean();

        const now = Date.now();
        const ackMs = cfg.ackHours * 3600000;
        const dayMs = 86400000;
        const fmt = (d) => (d ? new Date(d).toLocaleDateString("en-GB", { timeZone: IST }) : "");

        const data = rows.map((c) => {
            const created = new Date(c.createdAt).getTime();
            const end = c.closedAt ? new Date(c.closedAt).getTime() : now;
            const days = Math.round(((end - created) / dayMs) * 10) / 10;
            const open = SLA_OPEN.includes(c.status);
            let sla = "OK";
            if (open && days > cfg.closeDays) sla = "Overdue";
            else if (c.status === "submitted" && now - created > ackMs) sla = "Not acknowledged";
            else if (open && days > cfg.warnDays) sla = "Nearing deadline";
            else if (c.status === "closed" && c.closedAt && days > cfg.closeDays) sla = "Closed late";
            const r = c.reporter || {};
            return {
                no: c.complaintNo,
                filed: fmt(c.createdAt),
                cat: niceCat(c.category),
                sev: niceCat(c.severity),
                st: LABEL[c.status] || c.status,
                rep: r.disclosed ? [r.name, r.employeeCode, r.department].filter(Boolean).join(" / ") : "Anonymous",
                acc: (c.accused || []).map((a) => a.name).filter(Boolean).join(", "),
                dept: [...new Set((c.accused || []).map((a) => a.department).filter(Boolean))].join(", "),
                asg: (c.assignedTo || []).length,
                closed: fmt(c.closedAt),
                days,
                sla,
                _status: c.status, _cat: c.category, _sev: c.severity,
            };
        });

        const wb = new ExcelJS.Workbook();
        wb.creator = "Radnus CPMS";
        const ws = wb.addWorksheet("Complaints");
        ws.columns = [
            { header: "Complaint No", key: "no", width: 16 },
            { header: "Filed on", key: "filed", width: 13 },
            { header: "Category", key: "cat", width: 20 },
            { header: "Severity", key: "sev", width: 11 },
            { header: "Status", key: "st", width: 15 },
            { header: "Reporter", key: "rep", width: 28 },
            { header: "Accused", key: "acc", width: 30 },
            { header: "Accused department", key: "dept", width: 24 },
            { header: "Assigned members", key: "asg", width: 11 },
            { header: "Closed on", key: "closed", width: 13 },
            { header: "Days (open / to close)", key: "days", width: 13 },
            { header: "SLA", key: "sla", width: 18 },
        ];
        data.forEach((d) => ws.addRow(d));
        ws.getRow(1).font = { bold: true };
        ws.views = [{ state: "frozen", ySplit: 1 }];
        ws.autoFilter = { from: "A1", to: "L1" };

        // summary sheet
        const tally = (fn) => {
            const m = new Map();
            data.forEach((d) => { const k = fn(d); m.set(k, (m.get(k) || 0) + 1); });
            return [...m.entries()];
        };
        const closedRows = rows.filter((c) => c.status === "closed" && c.closedAt);
        const avg = closedRows.length
            ? Math.round((closedRows.reduce((s, c) => s + (new Date(c.closedAt) - new Date(c.createdAt)) / dayMs, 0) / closedRows.length) * 10) / 10
            : "n/a";
        const sm = wb.addWorksheet("Summary");
        sm.columns = [{ width: 34 }, { width: 18 }];
        const add = (a, b) => sm.addRow([a, b === undefined ? "" : b]);
        add("Generated on", new Date().toLocaleString("en-GB", { timeZone: IST }));
        add("Filters", JSON.stringify({ status: status || "all", category: category || "all", severity: severity || "all", from: req.query.from || "", to: req.query.to || "", search: q || "" }));
        if (rows.length === LIMIT) add("Note", `Limited to the latest ${LIMIT} complaints`);
        add("");
        add("Total complaints", data.length);
        add("Average resolution (days, closed only)", avg);
        add("SLA settings", `ack ${cfg.ackHours}h · warn ${cfg.warnDays}d · close ${cfg.closeDays}d`);
        add("");
        add("BY STATUS"); tally((d) => d.st).forEach(([k, v]) => add(k, v));
        add(""); add("BY CATEGORY"); tally((d) => d.cat).forEach(([k, v]) => add(k, v));
        add(""); add("BY SEVERITY"); tally((d) => d.sev).forEach(([k, v]) => add(k, v));
        add(""); add("BY SLA"); tally((d) => d.sla).forEach(([k, v]) => add(k, v));
        sm.eachRow((row) => { if (typeof row.getCell(1).value === "string" && row.getCell(1).value.startsWith("BY ")) row.font = { bold: true }; });

        await ComplaintAccessLog.create({
            complaintNo: "—", actorRole: "admin", actorName: "Admin",
            action: `exported ${data.length} complaint(s) to Excel`,
        });

        const today = new Date(now + 5.5 * 3600000).toISOString().slice(0, 10);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", `attachment; filename="complaints-${today}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/manage/stats   (admin)
router.get("/manage/stats", auth, adminOnly, async (req, res) => {
    try {
        const [byStatus, byCategory, total, unattended] = await Promise.all([
            Complaint.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
            Complaint.aggregate([{ $group: { _id: "$category", n: { $sum: 1 } } }]),
            Complaint.countDocuments({}),
            Complaint.countDocuments({ status: "submitted", createdAt: { $lt: new Date(Date.now() - (await getSettings()).ackHours * 3600000) } }),
        ]);
        res.json({
            success: true, total, unattended,
            byStatus: Object.fromEntries(byStatus.map((x) => [x._id, x.n])),
            byCategory: Object.fromEntries(byCategory.map((x) => [x._id, x.n])),
        });
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/manage?status=&category=&severity=&q=&page=
router.get("/manage", auth, complaintAccess, async (req, res) => {
    try {
        const { status, category, severity, q } = req.query;
        const filter = { ...scopeOf(req) };
        if (STATUSES.includes(status)) filter.status = status;
        if (CATEGORIES.includes(category)) filter.category = category;
        if (SEVERITIES.includes(severity)) filter.severity = severity;
        if (q && String(q).trim()) {
            const rx = new RegExp(esc(String(q).trim()), "i");
            filter.$and = [{ $or: [{ complaintNo: rx }, { "accused.name": rx }, { "reporter.name": rx }] }];
        }
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = 30;
        const [rows, total] = await Promise.all([
            Complaint.find(filter).select("-description -notes -timeline -evidence")
                .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            Complaint.countDocuments(filter),
        ]);
        const data = rows.map((c) => ({
            _id: c._id, complaintNo: c.complaintNo, category: c.category, severity: c.severity,
            status: c.status, reporter: reporterLabel(c.reporter),
            accused: (c.accused || []).map((a) => ({ name: a.name, department: a.department })),
            assignedCount: (c.assignedTo || []).length, createdAt: c.createdAt,
        }));
        res.json({ success: true, data, total, page, pages: Math.ceil(total / limit) || 1 });
    } catch (e) { serverErr(res, e); }
});

// GET /api/complaints/manage/:id
router.get("/manage/:id", auth, complaintAccess, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const c = await Complaint.findOne({ _id: req.params.id, ...scopeOf(req) })
            .select(req.cAccess.role === "admin" ? "+recusals" : "-recusals")
            .populate("assignedTo", "name role active").lean();
        if (!c) return fail(res, 404, "Not found");
        logAccess(req, c, "viewed");
        const shaped = manageShape(c);
        if (req.cAccess.role === "admin") {
            shaped.recusals = (c.recusals || []).map((r) => ({ memberName: r.memberName, reason: r.reason, at: r.at }));
        }

        // repeat-accused flag (admin only): other complaints naming the same employee
        if (req.cAccess.role === "admin") {
            const ids = (c.accused || []).filter((a) => a.employee).map((a) => a.employee);
            if (ids.length) {
                const rows = await Complaint.aggregate([
                    { $match: { _id: { $ne: c._id }, "accused.employee": { $in: ids } } },
                    { $unwind: "$accused" },
                    { $match: { "accused.employee": { $in: ids } } },
                    { $group: { _id: "$accused.employee", n: { $sum: 1 } } },
                ]);
                const counts = new Map(rows.map((r) => [String(r._id), r.n]));
                shaped.accusedHistory = c.accused
                    .filter((a) => a.employee && counts.get(String(a.employee)))
                    .map((a) => ({ name: a.name, otherComplaints: counts.get(String(a.employee)) }));
            }
        }
        res.json({ success: true, data: shaped });
    } catch (e) { serverErr(res, e); }
});

// PATCH /api/complaints/manage/:id/status   { status?, remark?, visibleToReporter?, severity? }
router.patch("/manage/:id/status", auth, complaintAccess, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const { status, severity } = req.body || {};
        const remark = String(req.body?.remark || "").trim().slice(0, 1000);
        const visible = req.body?.visibleToReporter !== false;
        const isAdmin = req.cAccess.role === "admin";

        if (!status && !severity) return fail(res, 400, "Nothing to update");
        if (status && !STATUSES.includes(status)) return fail(res, 400, "Invalid status");
        if (severity && !SEVERITIES.includes(severity)) return fail(res, 400, "Invalid severity");
        if (status && !isAdmin && COMMITTEE_BLOCKED.has(status)) return fail(res, 403, "Only Admin can set this status");
        if (status === "rejected" && !remark) return fail(res, 400, "A reason is required to reject a complaint");

        const c = await Complaint.findOne({ _id: req.params.id, ...scopeOf(req) });
        if (!c) return fail(res, 404, "Not found");
        if (!isAdmin && ["closed", "rejected", "withdrawn"].includes(c.status)) return fail(res, 403, "This complaint is closed");
        if (status && c.status === status) return fail(res, 400, "Complaint is already in this status");

        const who = actorOf(req);
        if (severity && severity !== c.severity) {
            c.severity = severity;
            c.timeline.push({ status: c.status, action: `Severity set to ${severity}`, visibleToReporter: false, byRole: who.role, byName: who.name });
        }
        if (status) {
            c.status = status;
            if (["closed", "rejected"].includes(status)) { c.closedAt = new Date(); if (status === "closed" && remark) c.resolution = remark; }
            if (status === "reopened") c.closedAt = null;
            c.timeline.push({
                status, action: `Status changed to ${LABEL[status]}`, message: remark,
                visibleToReporter: visible, byRole: who.role, byName: who.name,
            });
        }
        await c.save();
        logAccess(req, c, status ? `changed status to ${LABEL[status]}` : `set severity to ${severity}`);

        if (status) {
            const reporterId = await reporterIdOf(c._id);
            if (reporterId && visible) {
                notifyEmployee(reporterId, "complaint_status", "Complaint update",
                    `Your complaint ${c.complaintNo} is now: ${LABEL[status]}.`, "/employee/complaints");
            }
            if (isAdmin) {
                const members = await ComplaintCommittee.find({ _id: { $in: c.assignedTo }, active: true }).select("employee").lean();
                members.forEach((m) => {
                    if (String(m.employee) === reporterId) return; // a hidden reporter never gets case notifications
                    notifyEmployee(m.employee, "complaint_status", "Complaint status changed",
                        `${c.complaintNo} is now: ${LABEL[status]}.`, "/employee/complaint-committee");
                });
            } else {
                notifyAdmin({
                    type: "complaint_status", title: "Complaint status changed",
                    message: `${c.complaintNo} → ${LABEL[status]} (by ${who.name}).`, link: "/admin/complaints"
                });
            }
        }
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

// POST /api/complaints/manage/:id/notes   { text }
router.post("/manage/:id/notes", auth, complaintAccess, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const text = String(req.body?.text || "").trim().slice(0, 2000);
        if (!text) return fail(res, 400, "Note cannot be empty");
        const c = await Complaint.findOne({ _id: req.params.id, ...scopeOf(req) });
        if (!c) return fail(res, 404, "Not found");
        const who = actorOf(req);
        c.notes.push({ text, byName: who.name, byRole: who.role });
        await c.save();
        logAccess(req, c, "added internal note");
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

// POST /api/complaints/manage/:id/recuse   { reason }   (committee member only)
// Reason is stored for ADMIN only. Nothing about the reporter is read, written or notified here.
router.post("/manage/:id/recuse", auth, complaintAccess, async (req, res) => {
    try {
        if (req.cAccess.role !== "committee") return fail(res, 403, "Only committee members can recuse");
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const reason = String(req.body?.reason || "").trim().slice(0, 500);
        if (reason.length < 5) return fail(res, 400, "Please give a short reason");

        const memberId = req.cAccess.memberId;
        // one atomic update: only an ASSIGNED, in-scope, still-open complaint can be recused from
        const c = await Complaint.findOneAndUpdate(
            { _id: req.params.id, ...scopeOf(req), status: { $nin: ["closed", "rejected", "withdrawn"] } },
            {
                $pull: { assignedTo: memberId },
                $push: {
                    recusals: { member: memberId, memberName: req.cAccess.name || "Committee member", reason, at: new Date() },
                    timeline: {
                        status: "", action: "A committee member recused from this complaint",
                        visibleToReporter: false, byRole: "committee", byName: "Committee",
                    },
                },
            },
            { new: true }
        ).select("complaintNo assignedTo");
        if (!c) return fail(res, 404, "Not found");

        logAccess(req, c, "recused from complaint");
        // admin notification: complaint number only (no reason, no name, no reporter info)
        notifyAdmin({
            type: "complaint_status", title: "Committee member recused",
            message: `A committee member recused from ${c.complaintNo}.${(c.assignedTo || []).length ? "" : " No member is assigned now."}`,
            link: "/admin/complaints",
        });
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

// PATCH /api/complaints/manage/:id/assign   (admin)  { memberIds: [committeeMemberId] }
router.patch("/manage/:id/assign", auth, adminOnly, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const ids = [...new Set((req.body?.memberIds || []).map(String))].filter(isOid);
        const c = await Complaint.findById(req.params.id);
        if (!c) return fail(res, 404, "Not found");

        const withRecusals = await Complaint.findById(c._id).select("+recusals").lean();
        const recused = new Set((withRecusals?.recusals || []).map((r) => String(r.member)));
        if (ids.some((i) => recused.has(i))) return fail(res, 409, "A selected member has recused from this complaint");

        const members = await ComplaintCommittee.find({ _id: { $in: ids }, active: true }).lean();
        const accusedIds = new Set((c.accused || []).filter((a) => a.employee).map((a) => String(a.employee)));
        if (members.some((m) => accusedIds.has(String(m.employee)))) {
            return fail(res, 409, "A selected member is named in this complaint and cannot be assigned");
        }

        const before = new Set((c.assignedTo || []).map(String));
        c.assignedTo = members.map((m) => m._id);
        c.timeline.push({
            status: c.status, action: `Assigned to committee: ${members.map((m) => m.name).join(", ") || "none"}`,
            visibleToReporter: false, byRole: "admin", byName: "Admin",
        });
        if (c.status === "submitted" && members.length) {
            c.status = "under_review";
            c.timeline.push({ status: "under_review", action: "Status changed to Under Review", visibleToReporter: true, byRole: "admin", byName: "Admin" });
        }
        await c.save();
        logAccess(req, c, "assigned committee members");

        // Reporter may be a committee member too: they are silently excluded from notifications & inbox (scopeOf)
        const reporterId = await reporterIdOf(c._id);
        members.filter((m) => !before.has(String(m._id))).forEach((m) => {
            if (String(m.employee) === reporterId) return;
            notifyEmployee(m.employee, "complaint_assigned", "New complaint assigned",
                `Complaint ${c.complaintNo} has been assigned to you.`, "/employee/complaint-committee");
        });
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

// ═════════════════════════════════════════════════════════════════════════════
//  MESSAGE THREAD (reporter ↔ Admin/Committee) — reporter identity is never revealed
// ═════════════════════════════════════════════════════════════════════════════

// POST /api/complaints/mine/:id/messages   { text }
router.post("/mine/:id/messages", auth, employeeOnly, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const text = String(req.body?.text || "").trim().slice(0, 2000);
        if (!text) return fail(res, 400, "Message cannot be empty");
        const c = await Complaint.findOne({ _id: req.params.id, "reporter.employee": req.user.id });
        if (!c) return fail(res, 404, "Not found");
        if (["closed", "rejected", "withdrawn"].includes(c.status)) return fail(res, 400, "This complaint is closed");
        if ((c.messages || []).length >= 300) return fail(res, 400, "Message limit reached for this complaint");

        c.messages.push({ from: "reporter", text, byName: c.reporter.disclosed ? c.reporter.name : "Reporter" });
        await c.save();

        notifyAdmin({
            type: "complaint_message", title: "New message on a complaint",
            message: `The reporter replied on ${c.complaintNo}.`, link: "/admin/complaints", dedupeUnread: true
        });
        const members = await ComplaintCommittee.find({ _id: { $in: c.assignedTo }, active: true }).select("employee").lean();
        members.forEach((m) => {
            if (String(m.employee) === String(req.user.id)) return;
            notifyEmployee(m.employee, "complaint_message", "New message on a complaint",
                `The reporter replied on ${c.complaintNo}.`, "/employee/complaint-committee");
        });
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

// POST /api/complaints/manage/:id/messages   { text }
router.post("/manage/:id/messages", auth, complaintAccess, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const text = String(req.body?.text || "").trim().slice(0, 2000);
        if (!text) return fail(res, 400, "Message cannot be empty");
        const c = await Complaint.findOne({ _id: req.params.id, ...scopeOf(req) });
        if (!c) return fail(res, 404, "Not found");
        if (req.cAccess.role !== "admin" && ["closed", "rejected", "withdrawn"].includes(c.status)) return fail(res, 403, "This complaint is closed");
        if ((c.messages || []).length >= 300) return fail(res, 400, "Message limit reached for this complaint");

        const who = actorOf(req);
        c.messages.push({ from: "team", text, byName: who.name });
        await c.save();
        logAccess(req, c, "sent message to reporter");

        const reporterId = await reporterIdOf(c._id);
        if (reporterId) {
            notifyEmployee(reporterId, "complaint_message", "New message on your complaint",
                `You have a new message on complaint ${c.complaintNo}.`, "/employee/complaints");
        }
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

// ═════════════════════════════════════════════════════════════════════════════
//  ACCESS LOG (admin)
// ═════════════════════════════════════════════════════════════════════════════
router.get("/manage/:id/access-log", auth, adminOnly, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const data = await ComplaintAccessLog.find({ complaint: req.params.id }).sort({ at: -1 }).limit(100).lean();
        res.json({ success: true, data });
    } catch (e) { serverErr(res, e); }
});

router.get("/access-log", auth, adminOnly, async (req, res) => {
    try {
        const filter = {};
        const q = String(req.query.q || "").trim();
        if (q) filter.$or = [{ complaintNo: new RegExp(esc(q), "i") }, { actorName: new RegExp(esc(q), "i") }];
        const data = await ComplaintAccessLog.find(filter).sort({ at: -1 }).limit(200).lean();
        res.json({ success: true, data });
    } catch (e) { serverErr(res, e); }
});

// ═════════════════════════════════════════════════════════════════════════════
//  COMMITTEE MEMBERS (admin)
// ═════════════════════════════════════════════════════════════════════════════
router.get("/committee/members", auth, adminOnly, async (req, res) => {
    try {
        const data = await ComplaintCommittee.find({}).sort({ createdAt: 1 }).lean();
        res.json({ success: true, data });
    } catch (e) { serverErr(res, e); }
});

router.post("/committee/members", auth, adminOnly, async (req, res) => {
    try {
        const { employeeId, role } = req.body || {};
        if (!isOid(employeeId)) return fail(res, 400, "employeeId required");
        const emp = await Employee.findById(employeeId).select("name employeeId department status").lean();
        if (!emp || !OK_EMP_STATUS.includes(emp.status)) return fail(res, 404, "Active employee not found");
        if (await ComplaintCommittee.exists({ employee: emp._id })) return fail(res, 409, "Already a committee member");

        const m = await ComplaintCommittee.create({
            employee: emp._id, name: emp.name, employeeCode: emp.employeeId || "",
            department: emp.department || "", role: role === "presiding" ? "presiding" : "member",
        });
        notifyEmployee(emp._id, "complaint_assigned", "Complaint Committee",
            "You have been added to the Internal Complaint Committee.", "/employee/complaint-committee");
        res.status(201).json({ success: true, data: m });
    } catch (e) { serverErr(res, e); }
});

router.patch("/committee/members/:id", auth, adminOnly, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        const upd = {};
        if (typeof req.body?.active === "boolean") upd.active = req.body.active;
        if (["presiding", "member"].includes(req.body?.role)) upd.role = req.body.role;
        const m = await ComplaintCommittee.findByIdAndUpdate(req.params.id, upd, { new: true });
        if (!m) return fail(res, 404, "Not found");
        res.json({ success: true, data: m });
    } catch (e) { serverErr(res, e); }
});

router.delete("/committee/members/:id", auth, adminOnly, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return fail(res, 404, "Not found");
        await ComplaintCommittee.findByIdAndDelete(req.params.id);
        await Complaint.updateMany({ assignedTo: req.params.id }, { $pull: { assignedTo: req.params.id } });
        res.json({ success: true });
    } catch (e) { serverErr(res, e); }
});

module.exports = router;