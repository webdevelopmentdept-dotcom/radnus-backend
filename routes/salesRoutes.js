const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const ExcelJS = require("exceljs");

const auth = require("../middleware/auth");
const Employee = require("../models/Employee");
const SalesProduct = require("../models/SalesProduct");
const SalesOrder = require("../models/SalesOrder");
const { notifyAdmin } = require("../helpers/adminNotify");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const digits = (v) => String(v ?? "").replace(/\D/g, "");
const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? round2(n) : 0;
};

// ── Access helpers (same pattern as admissionRoutes.js) ──────────
const getFlags = async (req) => {
  // Admin is VIEW-ONLY: can read everything, never create or modify
  if (req.user?.role === "admin") return { isAdmin: true, canManage: false, canReport: true, name: "Admin" };
  if (req.user?.role === "hr") return { isAdmin: false, canManage: false, canReport: false };
  const emp = await Employee.findById(req.user?.id).select("name canManageSales salesReportAccess");
  return {
    isAdmin: false,
    canManage: !!emp?.canManageSales,
    canReport: !!emp?.salesReportAccess,
    name: emp?.name || "",
  };
};

const canManageSales = async (req, res, next) => {
  try {
    const f = await getFlags(req);
    if (!f.canManage) return res.status(403).json({ success: false, message: "You don't have access to the Sales module" });
    req.flags = f;
    next();
  } catch {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

const canViewSalesReport = async (req, res, next) => {
  try {
    const f = await getFlags(req);
    if (!f.canReport) return res.status(403).json({ success: false, message: "You don't have access to the Sales report" });
    req.flags = f;
    next();
  } catch {
    res.status(500).json({ success: false, message: "Access check failed" });
  }
};

// write=true  -> only the employee who created the order
// write=false -> owner, report-access users, admin (view only)
const loadOrder = (write) => async (req, res, next) => {
  try {
    const f = await getFlags(req);
    const order = await SalesOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    const isOwner = String(order.staffId) === String(req.user?.id);
    const ok = (f.canManage && isOwner) || (!write && (f.isAdmin || f.canReport));
    if (!ok) {
      return res.status(403).json({
        success: false,
        message: write ? "Only the employee who created this order can modify it" : "You don't have access to this order",
      });
    }
    req.flags = f;
    req.order = order;
    next();
  } catch {
    res.status(404).json({ success: false, message: "Order not found" });
  }
};

// ── Parsing / validation helpers ─────────────────────────────────
const TEXT_FIELDS = ["customerName", "shopName", "address", "remarks"];

// items from the form: [{ productId, qty, rate }] -> snapshot lines (brand + name copied from master)
async function resolveItems(raw) {
  if (!Array.isArray(raw)) throw new Error("Items must be a list");
  const ids = raw.map((i) => String(i?.productId || ""));
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new Error("Select a product for every item row");
  if (new Set(ids).size !== ids.length) throw new Error("The same product is added twice. Change its quantity instead");

  const prods = await SalesProduct.find({ _id: { $in: ids } });
  const byId = new Map(prods.map((p) => [String(p._id), p]));

  return raw.map((i) => {
    const p = byId.get(String(i.productId));
    if (!p) throw new Error("A selected product no longer exists");
    const qty = Number(i.qty);
    if (!Number.isInteger(qty) || qty < 1) throw new Error(`Enter a valid quantity for ${p.name}`);
    return { productId: p._id, brand: p.brand, name: p.name, qty };
  });
}

// Is this quotation number already used by another order?
async function assertQuotationFree(no, excludeId) {
  if (!no) return;
  const q = { quotationNo: SalesOrder.norm(no) };
  if (excludeId) q._id = { $ne: excludeId };
  const hit = await SalesOrder.findOne(q).select("_id customerName");
  if (hit) {
    const e = new Error(`Quotation No ${q.quotationNo} is already used (${hit.customerName || "another order"})`);
    e.status = 409;
    throw e;    o.orderDate = new Date();
  }
}

// Copy request body onto the order. lockItems: items / delivery / courier are frozen (payments exist)
async function applyBody(order, b, { lockItems = false } = {}) {
  if (b.orderDate) {
    const ist = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const picked = new Date(`${b.orderDate}T12:00:00+05:30`);
    if (Number.isNaN(picked.getTime()) || b.orderDate > ist(Date.now())) throw new Error("Invalid order date");
    if (!order.orderDate || ist(order.orderDate) !== b.orderDate) order.orderDate = picked;
  }
  TEXT_FIELDS.forEach((k) => {
    if (b[k] !== undefined) order[k] = String(b[k]).trim();
  });
  if (b.contactNo !== undefined) order.contactNo = digits(b.contactNo);
  if (b.alternateContactNo !== undefined) order.alternateContactNo = digits(b.alternateContactNo);

  if (b.whiteLabel !== undefined) {
    if (!["", "WITH", "WITHOUT"].includes(b.whiteLabel)) throw new Error("Invalid white labelling option");
    order.whiteLabel = b.whiteLabel;
  }

  if (b.quotationNo !== undefined) {
    const no = SalesOrder.norm(b.quotationNo);
    await assertQuotationFree(no, order._id);
    order.quotationNo = no; // "" -> undefined (setter)
  }

  if (!lockItems) {
    if (b.deliveryMode !== undefined) {
      if (!["", "COURIER", "DIRECT"].includes(b.deliveryMode)) throw new Error("Invalid delivery option");
      order.deliveryMode = b.deliveryMode;
    }
    if (b.courierCharge !== undefined) order.courierCharge = money(b.courierCharge);
    if (b.itemsTotal !== undefined) order.itemsTotal = money(b.itemsTotal);
    if (b.items !== undefined) order.items = await resolveItems(b.items);
  }
}

// Everything that must be true for a submitted order
function validateOrder(o) {
  const errs = [];
  if (!o.customerName) errs.push("Customer name is required");
  if (!o.shopName) errs.push("Shop name is required");
  if (!/^\d{10}$/.test(o.contactNo || "")) errs.push("Contact No must be 10 digits");
  if (o.alternateContactNo && !/^\d{10}$/.test(o.alternateContactNo)) errs.push("Alternate contact must be 10 digits");
  if (!o.address) errs.push("Full address is required");
  if (!o.whiteLabel) errs.push("Select With / Without White Labelling");
  if (!o.items || !o.items.length) errs.push("Add at least one product");
  if (!(o.itemsTotal > 0)) errs.push("Enter the total amount of the products");
  if (!o.deliveryMode) errs.push("Select Courier or Direct Buy");
  if (o.deliveryMode === "COURIER" && !(o.courierCharge > 0)) errs.push("Enter the courier charge");
  return errs;
}

// Validates the first payment (Advance / Full) that comes with Submit
function validateFirstPayment(p, grandTotal) {
  if (!p || typeof p !== "object") return "Enter the payment details (Advance or Full)";
  if (!["Advance", "Full"].includes(p.type)) return "Select Advance or Full payment";
  const amount = round2(p.amount);
  if (!(amount > 0)) return "Enter a valid payment amount";
  if (!SalesOrder.PAYMENT_MODES.includes(p.mode)) return "Select a payment mode";
  if (amount > grandTotal) return `Amount (₹${amount}) is more than the total (₹${grandTotal})`;
  if (p.type === "Full" && amount !== grandTotal) return `Full payment must be the total amount (₹${grandTotal})`;
  if (p.type === "Advance" && amount >= grandTotal) return "Advance must be less than the total. Select Full payment instead";
  if (p.paidDate && isNaN(new Date(p.paidDate))) return "Invalid paid date";
  return "";
}

const sendErr = (res, err) => {
  if (err?.code === 11000) {
    return res.status(409).json({ success: false, message: "This Quotation No is already used by another order" });
  }
  res.status(err?.status || 400).json({ success: false, message: err.message });
};

const buildFilter = (q, base = {}) => {
  const filter = { ...base };
  if (q.status) filter.status = q.status;
  if (q.staffId) filter.staffId = q.staffId;
  if (q.paymentStatus) filter.paymentStatus = q.paymentStatus;
  if (q.from || q.to) {
    filter.orderDate = {};
    if (q.from) filter.orderDate.$gte = new Date(q.from);
    if (q.to) filter.orderDate.$lte = new Date(new Date(q.to).setHours(23, 59, 59, 999));
  }
  if (q.search) {
    const rx = { $regex: String(q.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    filter.$or = [{ customerName: rx }, { shopName: rx }, { contactNo: rx }, { quotationNo: rx }];
  }
  return filter;
};

// ══════════════════════════════════════════════════════
//  ACCESS + PRODUCTS
// ══════════════════════════════════════════════════════
router.get("/my-access", auth, async (req, res) => {
  try {
    const f = await getFlags(req);
    res.json({ success: true, canManage: f.canManage, canReport: f.canReport });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/sales/products — dropdown data
router.get("/products", auth, canManageSales, async (req, res) => {
  try {
    const data = await SalesProduct.find({ active: true }).select("brand name").sort({ brand: 1, name: 1 }).lean();
    const brands = [...new Set(data.map((p) => p.brand))];
    res.json({ success: true, data, brands });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/sales/products  { brand, name } — employee adds a product (brand can be new too)
router.post("/products", auth, canManageSales, async (req, res) => {
  try {
    const brand = SalesProduct.norm(req.body.brand);
    const name = SalesProduct.norm(req.body.name);
    if (!brand) return res.status(400).json({ success: false, message: "Brand is required" });
    if (!name) return res.status(400).json({ success: false, message: "Product name is required" });
    if (brand.length > 30) return res.status(400).json({ success: false, message: "Brand name is too long" });
    if (name.length > 100) return res.status(400).json({ success: false, message: "Product name is too long" });

    const dupResponse = async () => {
      const existing = await SalesProduct.findOne({ brand, name }).select("brand name active");
      if (!existing) return false;
      res.status(409).json({
        success: false,
        duplicate: true,
        message: existing.active
          ? `${brand} - ${name} already exists. Select it from the list`
          : `${brand} - ${name} exists but is disabled by admin. Contact admin`,
        data: existing.active ? existing : null,
      });
      return true;
    };

    if (await dupResponse()) return;
    try {
      const p = await SalesProduct.create({ brand, name, source: "EMPLOYEE", createdByName: req.flags.name });
      return res.status(201).json({ success: true, data: { _id: p._id, brand: p.brand, name: p.name } });
    } catch (e) {
      if (e?.code === 11000 && (await dupResponse())) return; // two employees added it at the same moment
      throw e;
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  LISTS + REPORT
// ══════════════════════════════════════════════════════
// GET /api/sales/my?status=&search=
router.get("/my", auth, canManageSales, async (req, res) => {
  try {
    const data = await SalesOrder.find(buildFilter(req.query, { staffId: req.user.id })).sort({ updatedAt: -1 });
    res.json({ success: true, data, total: data.length });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/report", auth, canViewSalesReport, async (req, res) => {
  try {
    const data = await SalesOrder.find(buildFilter(req.query)).sort({ orderDate: -1 });
    const live = data.filter((o) => o.status !== "DRAFT");
    const summary = {
      total: data.length,
      drafts: data.length - live.length,
      quotationPending: data.filter((o) => o.status === "QUOTATION_PENDING").length,
      paymentPending: data.filter((o) => o.status === "PAYMENT_PENDING").length,
      fullyCompleted: data.filter((o) => o.status === "FULLY_COMPLETED").length,
      totalAmount: round2(live.reduce((a, o) => a + (o.grandTotal || 0), 0)),
      collected: round2(live.reduce((a, o) => a + (o.paidAmount || 0), 0)),
      balance: round2(live.reduce((a, o) => a + (o.balance || 0), 0)),
    };
    res.json({ success: true, summary, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get("/report/export", auth, canViewSalesReport, async (req, res) => {
  try {
    const data = await SalesOrder.find(buildFilter(req.query)).sort({ orderDate: -1 });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Sales");
    ws.columns = [
      { header: "Quotation No", key: "quotationNo", width: 18 },
      { header: "Date", key: "date", width: 12 },
      { header: "Customer", key: "customerName", width: 22 },
      { header: "Shop", key: "shopName", width: 22 },
      { header: "Contact", key: "contactNo", width: 14 },
      { header: "Alt Contact", key: "alt", width: 14 },
      { header: "Address", key: "address", width: 34 },
      { header: "White Label", key: "whiteLabel", width: 14 },
      { header: "Products", key: "products", width: 50 },
      { header: "Products Amount", key: "itemsTotal", width: 16 },
      { header: "Delivery", key: "delivery", width: 12 },
      { header: "Courier Charge", key: "courierCharge", width: 14 },
      { header: "Total", key: "grandTotal", width: 12 },
      { header: "Paid", key: "paidAmount", width: 12 },
      { header: "Balance", key: "balance", width: 12 },
      { header: "Status", key: "status", width: 18 },
      { header: "Employee", key: "staffName", width: 18 },
    ];
    ws.getRow(1).font = { bold: true };
    data.forEach((o) =>
      ws.addRow({
        quotationNo: o.quotationNo || (o.status === "DRAFT" ? "(draft)" : "(pending)"),
        date: o.orderDate ? new Date(o.orderDate).toLocaleDateString("en-IN") : "",
        customerName: o.customerName,
        shopName: o.shopName,
        contactNo: o.contactNo,
        alt: o.alternateContactNo,
        address: o.address,
        whiteLabel: o.whiteLabel === "WITH" ? "With" : o.whiteLabel === "WITHOUT" ? "Without" : "",
        products: (o.items || []).map((i) => `${i.brand} ${i.name} x${i.qty}`).join("\n"),
        itemsTotal: o.itemsTotal,
        delivery: o.deliveryMode === "COURIER" ? "Courier" : o.deliveryMode === "DIRECT" ? "Direct" : "",
        courierCharge: o.courierCharge,
        grandTotal: o.grandTotal,
        paidAmount: o.paidAmount,
        balance: o.balance,
        status: String(o.status).replace(/_/g, " "),
        staffName: o.staffName,
      })
    );
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="sales.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ success: false, message: err.message });
  }
});

// ══════════════════════════════════════════════════════
//  CREATE (saved as DRAFT)   POST /api/sales/create
// ══════════════════════════════════════════════════════
router.post("/create", auth, canManageSales, async (req, res) => {
  try {
    const b = req.body || {};
    if (!String(b.customerName || "").trim()) return res.status(400).json({ success: false, message: "Customer name is required" });
    if (!digits(b.contactNo)) return res.status(400).json({ success: false, message: "Contact No is required" });

    const order = new SalesOrder({
      staffId: req.user.id,
      staffName: req.flags.name,
      customerName: String(b.customerName).trim(),
      contactNo: digits(b.contactNo),
    });
    await applyBody(order, b);
    await order.save();
    res.status(201).json({ success: true, data: order });
  } catch (err) {
    sendErr(res, err);
  }
});

router.get("/:id", auth, loadOrder(false), (req, res) => {
  res.json({ success: true, data: req.order });
});

// ══════════════════════════════════════════════════════
//  UPDATE   PUT /api/sales/:id   — owner only
//  Draft     -> free edit.
//  Submitted -> customer details / white label / remarks / quotation no (typo fix) editable.
//               Items, delivery and courier charge are locked while payments exist.
// ══════════════════════════════════════════════════════
router.put("/:id", auth, loadOrder(true), async (req, res) => {
  try {
    const o = req.order;
    const draft = o.status === "DRAFT";
    const lockItems = !draft && (o.payments || []).length > 0;

    await applyBody(o, req.body || {}, { lockItems });
    if (!draft) {
      SalesOrder.recalc(o);
      const errors = validateOrder(o);
      if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });
    }
    await o.save();
    res.json({ success: true, data: o });
  } catch (err) {
    sendErr(res, err);
  }
});

// ══════════════════════════════════════════════════════
//  SUBMIT   POST /api/sales/:id/submit
//  body: { quotationNo?, payment?: { type: "Advance"|"Full", amount, mode, refNo, paidDate } }
//  Quotation no. and payment are both OPTIONAL here. Whatever is missing stays pending:
//    no quotation no. -> QUOTATION_PENDING,  quotation no. but balance left -> PAYMENT_PENDING,  all done -> FULLY_COMPLETED
// ══════════════════════════════════════════════════════
router.post("/:id/submit", auth, loadOrder(true), async (req, res) => {
  try {
    const o = req.order;
    if (o.status !== "DRAFT") return res.status(400).json({ success: false, message: "This order is already submitted" });

    const b = req.body || {};
    if (b.quotationNo !== undefined) {
      const no = SalesOrder.norm(b.quotationNo);
      await assertQuotationFree(no, o._id);
      o.quotationNo = no;
    }
    SalesOrder.recalc(o); // fresh totals before checking the payment

    const errors = validateOrder(o);
    if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });

    if (b.payment) {
      const payErr = validateFirstPayment(b.payment, o.grandTotal);
      if (payErr) return res.status(400).json({ success: false, message: payErr });
      const p = b.payment;
      o.payments.push({
        amount: round2(p.amount),
        type: p.type,
        paidDate: p.paidDate ? new Date(p.paidDate) : new Date(),
        mode: p.mode,
        refNo: String(p.refNo || "").trim(),
        receivedByName: req.flags.name,
      });
    }
    o.status = "QUOTATION_PENDING"; // the real stage is worked out in pre-save
    o.submittedAt = new Date();
    // o.orderDate = new Date();
    await o.save();

    notifyAdmin({
      type: "general",
      title: "New Sales Order 🧾",
      message: `${o.customerName} (${o.quotationNo || "quotation pending"}) — ₹${o.grandTotal}, paid ₹${o.paidAmount}. By ${o.staffName || "staff"}.`,
      link: "/admin/sales",
    });
    res.json({ success: true, data: o });
  } catch (err) {
    sendErr(res, err);
  }
});

// ══════════════════════════════════════════════════════
//  QUOTATION NO. (added later, when the office has made the quotation)
//  PUT /api/sales/:id/quotation   body: { quotationNo }
// ══════════════════════════════════════════════════════
router.put("/:id/quotation", auth, loadOrder(true), async (req, res) => {
  try {
    const o = req.order;
    if (o.status === "DRAFT") return res.status(400).json({ success: false, message: "Submit the order first" });
    const no = SalesOrder.norm(req.body.quotationNo);
    if (!no) return res.status(400).json({ success: false, message: "Enter the Quotation No" });
    await assertQuotationFree(no, o._id);
    o.quotationNo = no;
    await o.save(); // quotation no. in -> Payment Pending, or Fully Completed if it is already fully paid
    if (o.status === "FULLY_COMPLETED") {
      notifyAdmin({
        type: "general",
        title: "Sales Order Fully Completed ✅",
        message: `${o.customerName} (${o.quotationNo}) is fully paid — ₹${o.grandTotal}.`,
        link: "/admin/sales",
        dedupeUnread: true,
      });
    }
    res.json({ success: true, data: o });
  } catch (err) {
    sendErr(res, err);
  }
});

// ══════════════════════════════════════════════════════
//  PAYMENTS (advance / installments after submit)
//  POST   /api/sales/:id/payments               body: { amount, mode, refNo, paidDate }
//  DELETE /api/sales/:id/payments/:paymentId    (fix a wrong entry)
// ══════════════════════════════════════════════════════
router.post("/:id/payments", auth, loadOrder(true), async (req, res) => {
  try {
    const o = req.order;
    if (o.status === "DRAFT") return res.status(400).json({ success: false, message: "Submit the order before recording payments" });
    if (o.balance <= 0) return res.status(400).json({ success: false, message: "This order is already fully paid" });

    const amount = round2(req.body.amount);
    if (!(amount > 0)) return res.status(400).json({ success: false, message: "Enter a valid amount" });
    if (amount > o.balance) {
      return res.status(400).json({ success: false, message: `Amount (₹${amount}) is more than the balance (₹${o.balance})` });
    }
    if (!SalesOrder.PAYMENT_MODES.includes(req.body.mode)) {
      return res.status(400).json({ success: false, message: "Select a payment mode" });
    }
    const paidDate = req.body.paidDate ? new Date(req.body.paidDate) : new Date();
    if (isNaN(paidDate)) return res.status(400).json({ success: false, message: "Invalid paid date" });

    // first payment = Advance (or Full when it covers everything), after that = Balance
    const payType = (o.payments || []).length === 0 ? (amount === o.grandTotal ? "Full" : "Advance") : "Balance";
    o.payments.push({
      amount,
      type: payType,
      paidDate,
      mode: req.body.mode,
      refNo: String(req.body.refNo || "").trim(),
      receivedByName: req.flags.name,
    });
    await o.save();

    if (o.status === "FULLY_COMPLETED") {
      notifyAdmin({
        type: "general",
        title: "Sales Order Fully Completed ✅",
        message: `${o.customerName} (${o.quotationNo || "—"}) has paid the full amount ₹${o.grandTotal}.`,
        link: "/admin/sales",
        dedupeUnread: true,
      });
    }
    res.status(201).json({ success: true, data: o });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete("/:id/payments/:paymentId", auth, loadOrder(true), async (req, res) => {
  try {
    const o = req.order;
    const pay = o.payments.id(req.params.paymentId);
    if (!pay) return res.status(404).json({ success: false, message: "Payment not found" });
    pay.deleteOne();
    await o.save();
    res.json({ success: true, data: o });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE order — owner only. Blocked while payments exist: remove those first.
router.delete("/:id", auth, loadOrder(true), async (req, res) => {
  try {
    const o = req.order;
    if ((o.payments || []).length > 0) {
      return res.status(400).json({
        success: false,
        message: "This order has recorded payments. Remove the payments first, then delete the order.",
      });
    }
    await o.deleteOne();
    res.json({ success: true, message: o.status === "DRAFT" ? "Draft deleted" : "Order deleted" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;