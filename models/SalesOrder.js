const mongoose = require("mongoose");

const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const PAYMENT_TYPES = ["Advance", "Balance", "Full"];
const PAYMENT_MODES = ["Cash", "UPI", "Bank", "Card", "Other"];

const itemSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesProduct", default: null },
    // snapshot: renaming a product later never changes an old quotation
    brand: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    qty: { type: Number, required: true, min: 1 },
    // No per-product rate any more. These two stay only so old orders still load.
    rate: { type: Number, default: 0, min: 0 },
    amount: { type: Number, default: 0 },
  },
  { _id: true }
);

const paymentSchema = new mongoose.Schema(
  {
    amount: { type: Number, required: true, min: 0.01 },
    type: { type: String, enum: PAYMENT_TYPES, default: "Advance" },
    paidDate: { type: Date, default: Date.now },
    mode: { type: String, enum: PAYMENT_MODES, required: true },
    refNo: { type: String, default: "", trim: true },
    receivedByName: { type: String, default: "" },
  },
  { timestamps: true }
);

const salesOrderSchema = new mongoose.Schema(
  {
    // Quotation no. is typed manually (made in the office). Empty on drafts.
    // Setter turns "" into undefined so the sparse unique index ignores drafts.
    quotationNo: {
      type: String,
      set: (v) => (v ? norm(v) : undefined),
    },

    // ── Customer ─────────────────────────
    customerName: { type: String, default: "", trim: true },
    shopName: { type: String, default: "", trim: true },
    contactNo: { type: String, default: "", trim: true },
    alternateContactNo: { type: String, default: "", trim: true },
    address: { type: String, default: "", trim: true },

    whiteLabel: { type: String, enum: ["", "WITH", "WITHOUT"], default: "" },

    // ── Products ─────────────────────────
    items: [itemSchema],

    // ── Delivery ─────────────────────────
    deliveryMode: { type: String, enum: ["", "COURIER", "DIRECT"], default: "" },
    courierCharge: { type: Number, default: 0, min: 0 },

    // ── Amounts (all auto) ───────────────
    itemsTotal: { type: Number, default: 0 }, // total amount of the products, typed by the employee
    grandTotal: { type: Number, default: 0 }, // itemsTotal + courierCharge (GST included)
    payments: [paymentSchema],
    paidAmount: { type: Number, default: 0 },
    balance: { type: Number, default: 0 },
    paymentStatus: { type: String, enum: ["PENDING", "PARTIAL", "PAID"], default: "PENDING" },

    // ── Lifecycle ────────────────────────
    // DRAFT -> (submitted) QUOTATION_PENDING -> PAYMENT_PENDING -> FULLY_COMPLETED
    // After submit the stage is worked out automatically from quotationNo + balance (see recalc).
    // QUOTATION_ISSUED / FULLY_PAID are the old names, kept only so old orders can still be saved.
    status: {
      type: String,
      enum: ["DRAFT", "QUOTATION_PENDING", "PAYMENT_PENDING", "FULLY_COMPLETED", "QUOTATION_ISSUED", "FULLY_PAID"],
      default: "DRAFT",
    },
    orderDate: { type: Date, default: Date.now },
    submittedAt: { type: Date, default: null },
    fullyPaidAt: { type: Date, default: null },
    remarks: { type: String, default: "", trim: true },

    // Employee who created it
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true },
    staffName: { type: String, required: true },
  },
  { timestamps: true }
);

// Totals, payment status and the stage (quotation pending / payment pending / fully completed). Exported so it can be tested without a DB.
function recalc(doc) {
  doc.itemsTotal = round2(doc.itemsTotal); // typed by the employee, not calculated from items

  if (doc.deliveryMode !== "COURIER") doc.courierCharge = 0; // direct buy -> no courier charge
  doc.grandTotal = round2(doc.itemsTotal + (doc.courierCharge || 0));

  const paid = round2((doc.payments || []).reduce((a, p) => a + (p.amount || 0), 0));
  doc.paidAmount = paid;
  doc.balance = round2(Math.max(0, doc.grandTotal - paid));
  doc.paymentStatus = paid <= 0 ? "PENDING" : doc.balance === 0 ? "PAID" : "PARTIAL";

  // Stage of a submitted order:
  //   no quotation no. yet            -> QUOTATION_PENDING (payment may or may not be done)
  //   quotation no. in, balance > 0   -> PAYMENT_PENDING
  //   quotation no. in, balance = 0   -> FULLY_COMPLETED
  if (doc.status !== "DRAFT") {
    const next = !doc.quotationNo
      ? "QUOTATION_PENDING"
      : doc.grandTotal > 0 && doc.balance === 0
      ? "FULLY_COMPLETED"
      : "PAYMENT_PENDING";
    if (next === "FULLY_COMPLETED") {
      if (doc.status !== "FULLY_COMPLETED" || !doc.fullyPaidAt) doc.fullyPaidAt = new Date();
    } else {
      doc.fullyPaidAt = null;
    }
    doc.status = next;
  }
}

salesOrderSchema.pre("save", function (next) {
  recalc(this);
  next();
});

salesOrderSchema.index({ quotationNo: 1 }, { unique: true, sparse: true });
salesOrderSchema.index({ staffId: 1, updatedAt: -1 });
salesOrderSchema.index({ status: 1 });
salesOrderSchema.index({ contactNo: 1 });

const Model = mongoose.model("SalesOrder", salesOrderSchema);
Model.PAYMENT_TYPES = PAYMENT_TYPES;
Model.PAYMENT_MODES = PAYMENT_MODES;
Model.recalc = recalc;
Model.norm = norm;
module.exports = Model;