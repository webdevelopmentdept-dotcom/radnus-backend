const express = require("express");
const multer = require("multer");
const auth = require("../middleware/auth");
const Employee = require("../models/Employee");
const Statement = require("../models/SalaryStatement");
const Row = require("../models/SalaryStatementRow");
const parseSalaryStatement = require("../helpers/salaryStatementParser");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// HR mattum (Admin kidaiyaathu)
const hr = [auth, (req, res, next) =>
  req.user?.role === "hr" ? next() : res.status(403).json({ success: false, message: "HR_ONLY" })];

const actor = (req) => req.actor?.name || "HR";

const stillWorking = { exitType: { $nin: ["relieved", "fired"] }, accessDeactivated: { $ne: true } };

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
const fail = (res, code, message) => res.status(code).json({ success: false, message });

const isLocked = (row) => row.status === "approved" && row.paymentStatus === "PAID";

// ── Excel upload ──
router.post("/upload", hr, upload.single("file"), wrap(async (req, res) => {
  const month = Number(req.body.month);
  const year = Number(req.body.year);
  if (!(month >= 1 && month <= 12) || !year) return fail(res, 400, "Please select month and year");
  if (!req.file) return fail(res, 400, "Excel file is required");

  let parsed;
  try { parsed = parseSalaryStatement(req.file.buffer); }
  catch (err) { return fail(res, 400, err.message); }

  let statement = await Statement.findOne({ month, year });
  if (statement) {
    const used = await Row.exists({ statement_id: statement._id, approvedAt: { $ne: null } });
    if (used) return fail(res, 409, "This month is already approved and cannot be uploaded again");
    await Row.deleteMany({ statement_id: statement._id });
  } else {
    statement = new Statement({ month, year });
  }

  statement.set({
    sheetName: parsed.sheetName,
    fileName: req.file.originalname,
    columns: parsed.columns,
    merges: parsed.merges,
    uploadedBy: actor(req),
  });
  await statement.save();
  await Row.insertMany(parsed.rows.map((r) => ({ ...r, statement_id: statement._id })));

  res.json({ success: true, data: { statementId: statement._id } });
}));

// ── Account person list / select ──
router.get("/account-employees", hr, wrap(async (req, res) => {
  const data = await Employee.find({ department: { $regex: "account", $options: "i" }, ...stillWorking })
    .select("name email department canViewSalaryStatement").sort({ name: 1 });
  res.json({ success: true, data });
}));

router.patch("/account-access/:id", hr, wrap(async (req, res) => {
  const employee = await Employee.findOne({ _id: req.params.id, ...stillWorking });
  if (!employee) return fail(res, 404, "Employee not found");
  const enabled = !!req.body.enabled;
  if (enabled) await Employee.updateMany({}, { canViewSalaryStatement: false });
  await Employee.updateOne({ _id: employee._id }, { canViewSalaryStatement: enabled });
  res.json({ success: true });
}));

// ── Statement view: GET /?month=12&year=2026 ──
router.get("/", hr, wrap(async (req, res) => {
  const statement = await Statement.findOne({
    month: Number(req.query.month), year: Number(req.query.year),
  }).lean();
  if (!statement) return res.json({ success: true, data: null });
  const rows = await Row.find({ statement_id: statement._id }).sort({ order: 1 }).lean();
  res.json({ success: true, data: { statement, rows } });
}));

// ── HR edit: { cells: { "7": 2, "8": 800 } } (column index: value) ──
router.put("/rows/:rowId", hr, wrap(async (req, res) => {
  const row = await Row.findById(req.params.rowId);
  if (!row) return fail(res, 404, "Row not found");
  if (row.type === "header") return fail(res, 400, "Heading rows cannot be edited");
  if (isLocked(row)) return fail(res, 400, "Paid rows are locked");

  const statement = await Statement.findById(row.statement_id);
  const cells = [...row.cells];
  const changes = [];

  for (const [key, raw] of Object.entries(req.body.cells || {})) {
    const column = Number(key);
    if (!Number.isInteger(column) || column < 0 || column >= statement.columns.length) continue;
    const trimmed = String(raw ?? "").trim();
    const value = trimmed === "" ? null : isNaN(Number(trimmed)) ? trimmed : Number(trimmed);
    if (value === (cells[column] ?? null)) continue;
    changes.push({ column, oldValue: cells[column], newValue: value, by: actor(req) });
    cells[column] = value;
  }
  if (!changes.length) return res.json({ success: true, data: row });

  row.cells = cells;
  row.markModified("cells");
  row.editHistory.push(...changes);
  row.editedBy = actor(req);
  row.editedAt = new Date();
  row.status = "draft"; // thirumba approve pannanum
  if (row.correctionRequest) row.correctionRequest.open = false;

  const remarksCol = statement.columns.findIndex((c) => /^remarks$/i.test(c));
  if (row.type === "employee" && changes.some((c) => c.column === remarksCol)) {
    row.paymentStatus = String(cells[remarksCol] ?? "").toUpperCase();
    const paid = row.paymentStatus === "PAID";
    row.paidBy = paid ? actor(req) : "";
    row.paidAt = paid ? new Date() : undefined;
  }

  await row.save();
  res.json({ success: true, data: row });
}));

// ── Approve: { scope: "all" | "department" | "row", department, rowId } ──
router.post("/:id/approve", hr, wrap(async (req, res) => {
  const { scope, department, rowId } = req.body;
  if (!(await Employee.exists({ canViewSalaryStatement: true, ...stillWorking }))) {
    return fail(res, 400, "Please select an Account person first");
  }

  const filter = { statement_id: req.params.id, status: "draft", type: { $in: ["employee", "total"] } };
  if (scope === "department" && department) filter.department = department;
  else if (scope === "row" && rowId) filter._id = rowId;
  else if (scope !== "all") return fail(res, 400, "Invalid approve request");

  const result = await Row.updateMany(filter, {
    status: "approved", approvedBy: actor(req), approvedAt: new Date(),
  });
  res.json({ success: true, approved: result.modifiedCount });
}));

// ── HR mark PAID ──
router.post("/rows/:rowId/pay", hr, wrap(async (req, res) => {
  const row = await Row.findOneAndUpdate(
    { _id: req.params.rowId, type: "employee", status: "approved", paymentStatus: { $ne: "PAID" } },
    { paymentStatus: "PAID", paidBy: actor(req), paidAt: new Date() },
    { new: true }
  );
  if (!row) return fail(res, 400, "Only approved, unpaid rows can be marked as paid");
  res.json({ success: true, data: row });
}));

// ═════════ Account person ═════════
const accountOnly = [auth, async (req, res, next) => {
  try {
    const id = req.user?.id;
    if (!["hr", "admin"].includes(req.user?.role) && Employee.db.base.isValidObjectId(id)) {
      const emp = await Employee.findById(id).select("name canViewSalaryStatement");
      if (emp?.canViewSalaryStatement) { req.accountName = emp.name; return next(); }
    }
    return fail(res, 403, "Salary Statement access illa");
  } catch (err) { return fail(res, 500, err.message); }
}];

// menu kaattanuma nu check panna
router.get("/account/me", accountOnly, (req, res) => res.json({ success: true }));

// approve aana rows irukka months
router.get("/account/months", accountOnly, wrap(async (req, res) => {
  const ids = await Row.distinct("statement_id", { status: "approved" });
  const data = await Statement.find({ _id: { $in: ids } })
    .select("month year").sort({ year: -1, month: -1 });
  res.json({ success: true, data });
}));

// GET /account?month=12&year=2026
router.get("/account", accountOnly, wrap(async (req, res) => {
  const statement = await Statement.findOne({
    month: Number(req.query.month), year: Number(req.query.year),
  }).lean();
  if (!statement) return res.json({ success: true, data: null });

  const all = await Row.find({ statement_id: statement._id })
    .select("-editHistory").sort({ order: 1 }).lean();
  const approved = all.filter((r) => r.status === "approved");
  if (!approved.length) return res.json({ success: true, data: null });

  const departments = new Set(approved.map((r) => r.department));
  const rows = all.filter((r) =>
    ["employee", "total"].includes(r.type)
      ? r.status === "approved"
      : departments.has(r.department) || r.order === 0
  );
  res.json({ success: true, data: { statement, rows } });
}));

router.post("/account/rows/:rowId/pay", accountOnly, wrap(async (req, res) => {
  const row = await Row.findOneAndUpdate(
    { _id: req.params.rowId, type: "employee", status: "approved", paymentStatus: { $ne: "PAID" } },
    { paymentStatus: "PAID", paidBy: req.accountName, paidAt: new Date(), "correctionRequest.open": false },
    { new: true, projection: { editHistory: 0 } }
  );
  if (!row) return fail(res, 400, "Salary Statement access illa");
  res.json({ success: true, data: row });
}));

router.post("/account/rows/:rowId/request", accountOnly, wrap(async (req, res) => {
  const message = String(req.body.message || "").trim();
  if (!message) return fail(res, 400, "Please enter the correction needed");
  const row = await Row.findOneAndUpdate(
    { _id: req.params.rowId, type: "employee", status: "approved", paymentStatus: { $ne: "PAID" } },
    { correctionRequest: { message, by: req.accountName, at: new Date(), open: true } },
    { new: true, projection: { editHistory: 0 } }
  );
  if (!row) return fail(res, 400, "A request cannot be sent for this row");
  res.json({ success: true, data: row });
}));

// ── Delete draft statement ──
router.delete("/:id", hr, wrap(async (req, res) => {
  const used = await Row.exists({ statement_id: req.params.id, approvedAt: { $ne: null } });
  if (used) return fail(res, 409, "Approved statements cannot be deleted");

  const statement = await Statement.findByIdAndDelete(req.params.id);
  if (!statement) return fail(res, 404, "Statement not found");
  await Row.deleteMany({ statement_id: statement._id });
  res.json({ success: true });
}));


module.exports = router;