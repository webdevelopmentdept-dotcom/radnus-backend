const mongoose = require("mongoose");

// ── Sub-schema for each govt document (reused 10 times below) ──────────────
const docFieldSchema = {
  url: { type: String, default: "" },
  uploadedAt: { type: Date, default: null },
  status: { type: String, enum: ["pending", "uploaded"], default: "pending" },
};

const loanCustomerSchema = new mongoose.Schema(
  {
    // ── Tab 1: Customer Basic Details ─────────────────────────────────────
    customerName: { type: String, required: true, trim: true },
    loanDate: { type: Date, default: Date.now },
    communicationAddress: { type: String, default: "" },
    unitAddress: { type: String, default: "" },
    // ── Family details ──
    fatherName: { type: String, default: "", trim: true },
    fatherOccupation: { type: String, default: "", trim: true },
    maritalStatus: { type: String, enum: ["", "Married", "Unmarried"], default: "" },
    spouseName: { type: String, default: "", trim: true },
    spouseOccupation: { type: String, default: "", trim: true },
    businessType: { type: String, default: "" },
    businessSubType: { type: String, default: "" },
    scheme: {
      type: String,
      enum: ["PMEGP", "UYEGP", "AABCS", "NEEDS", "TABCEDCO", "TWEES", "PMFME"],
      default: "",
    },
    loanValue: { type: Number, default: 0 },
    contactNo: { type: String, required: true, trim: true },
    alternateContactNo: { type: String, default: "", trim: true },
    mailId: { type: String, default: "", trim: true },
    bankName: { type: String, default: "" },
    ifscCode: { type: String, default: "", uppercase: true },

    // Telecaller who created this record (auto from login)
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true },
    staffName: { type: String, required: true },

    // ── Govt Documents (file upload, Cloudinary URLs) ──────────────────────
    documents: {
      aadharCard: docFieldSchema,
      passportPhoto: docFieldSchema,
      signature: docFieldSchema,
      study10th12th: docFieldSchema,
      community: docFieldSchema,
      pancard: docFieldSchema,
      rationCard: docFieldSchema,
      bankPassbook: docFieldSchema,
      gasBill: docFieldSchema,
      ebBill: docFieldSchema,
    },

    // ── Tab 2: Process Checklist ─────────────────────────────────────────
    checklist: {
      cibilVerification: { type: Boolean, default: false },
      documentCollection: { type: Boolean, default: false },
      applicationProcess: { type: Boolean, default: false },
      quotation: { type: Boolean, default: false },
      auditorReference: { type: Boolean, default: false },
      documentPayment: { type: Boolean, default: false },
      finalisationVerification: { type: Boolean, default: false },
      finalSubmission: { type: Boolean, default: false },
      courier: { type: Boolean, default: false },
      completed: { type: Boolean, default: false },
    },

    // Optional per-stage remark, one text field per checklist key
    checklistRemarks: {
      cibilVerification: { type: String, default: "" },
      documentCollection: { type: String, default: "" },
      applicationProcess: { type: String, default: "" },
      quotation: { type: String, default: "" },
      auditorReference: { type: String, default: "" },
      documentPayment: { type: String, default: "" },
      finalisationVerification: { type: String, default: "" },
      finalSubmission: { type: String, default: "" },
      courier: { type: String, default: "" },
      completed: { type: String, default: "" },
    },

    // Optional per-stage date — only used for documentPayment & courier on the UI,
    // but kept for all keys so the pattern stays consistent with checklistRemarks
    checklistDates: {
      cibilVerification: { type: Date, default: null },
      documentCollection: { type: Date, default: null },
      applicationProcess: { type: Date, default: null },
      quotation: { type: Date, default: null },
      auditorReference: { type: Date, default: null },
      documentPayment: { type: Date, default: null },
      finalisationVerification: { type: Date, default: null },
      finalSubmission: { type: Date, default: null },
      courier: { type: Date, default: null },
      completed: { type: Date, default: null },
    },

    // Document Payment stage-la customer kitta vaangina amount (₹)
    checklistAmounts: {
      documentPayment: { type: Number, default: null },
    },

    // true = documentation vera idathula pannanga → amount illa, incentive illa
    documentPaymentExternal: { type: Boolean, default: false },

    processPercent: { type: Number, default: 0 },
    reasonForPending: { type: String, default: "" },

    status: {
      type: String,
      enum: ["IN_PROGRESS", "COMPLETED"],
      default: "IN_PROGRESS",
    },

    // ── Incentive eligibility (Online Loan Application + Projection Dispatch) ──
    // "Online Loan Application" label re-uses checklist.applicationProcess,
    // "Projection Dispatch" label re-uses checklist.courier. Field names kept
    // as-is so existing saved records don't need a migration.
    incentive: {
      eligibility: {
        type: String,
        enum: ["Not Eligible", "Eligible for Processing", "Paid", "Rejected", "Removed"],
        default: "Not Eligible",
      },
      amountSetByHr: { type: Boolean, default: false },
      amountSetByName: { type: String, default: "" },
      amountSetAt: { type: Date, default: null },

      eligibleAt: { type: Date, default: null },
      amount: { type: Number, default: 0 },
      paidAt: { type: Date, default: null },
      paidBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
      paidByName: { type: String, default: "" },
      paidRemark: { type: String, default: "" },

      rejectedAt: { type: Date, default: null },
      rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
      rejectedByName: { type: String, default: "" },
      rejectedRemark: { type: String, default: "" },

      removedAt: { type: Date, default: null },
      removedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
      removedByName: { type: String, default: "" },
      removedRemark: { type: String, default: "" },
    },
    // ── Followup team (handoff after employee marks checklist.completed) ──
    followup: {
      status: { type: String, enum: ["NONE", "PENDING", "COMPLETED"], default: "NONE" },
      handedOverAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },

      // Which Followup employee is handling this lead (claimed by employee, or set by admin)
      assignedTo: {
        employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
        name: { type: String, default: "" },
        assignedAt: { type: Date, default: null },
      },

      dicOffice: {
        state: { type: String, enum: ["", "PENDING", "REJECTED", "FORWARDED", "COMPLETED", "NOT_COMPLETED"], default: "" },
        reason: { type: String, default: "" },
        updatedAt: { type: Date, default: null },
        updatedByName: { type: String, default: "" },
        notes: [{ _id: false, text: String, state: String, at: { type: Date, default: Date.now }, byName: String }],
      },
      bank: {
        state: { type: String, enum: ["", "PENDING", "PROCESS", "SANCTIONED", "REJECTED", "COMPLETED", "NOT_COMPLETED"], default: "" },
        reason: { type: String, default: "" },
        updatedAt: { type: Date, default: null },
        updatedByName: { type: String, default: "" },
        notes: [{ _id: false, text: String, state: String, at: { type: Date, default: Date.now }, byName: String }],
      },
      // every change + reason (admin timeline-ku)
      history: [
        {
          step: { type: String, default: "" },   // "dicOffice" | "bank"
          state: { type: String, default: "" },  // "" = cleared
          reason: { type: String, default: "" },
          at: { type: Date, default: Date.now },
          byName: { type: String, default: "" },
        },
      ],
    },

    // ── Application person (Loan Process → View Details) ──  ⬅ INDHA BLOCK PUDHUSU
    application: {
      status: { type: String, enum: ["PENDING", "COMPLETED"], default: "PENDING" },
      // Manual "Mark as Reapplication" (tag mattum, counts/incentive-ku side effect illa)
      reapplication: {
        count: { type: Number, default: 0 },
        lastAt: { type: Date, default: null },
        lastByName: { type: String, default: "" },
        lastReason: { type: String, default: "" },
        history: [
          {
            at: { type: Date, default: Date.now },
            reason: { type: String, default: "" },
            byId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
            byName: { type: String, default: "" },
            markedAt: { type: Date, default: Date.now },
          },
        ],
      },
      completedAt: { type: Date, default: null },
      assignedTo: {
        employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
        name: { type: String, default: "" },
        assignedAt: { type: Date, default: null },
      },
    },
  },
  { timestamps: true }
);

// Auto-calculate processPercent whenever checklist changes
loanCustomerSchema.pre("save", function (next) {
  const stages = Object.values(this.checklist.toObject ? this.checklist.toObject() : this.checklist);
  const total = stages.length;
  const done = stages.filter(Boolean).length;
  this.processPercent = total ? Math.round((done / total) * 100) : 0;
  this.status = this.checklist.completed ? "COMPLETED" : "IN_PROGRESS";

  // Auto-flip incentive eligibility based on the 2 mandatory activities.
  // Never downgrade automatically once it's "Paid" — manual/locked state.
  // Never downgrade automatically once it's "Paid", "Rejected" or "Removed" — manual/locked state.
  if (
    this.incentive.eligibility !== "Paid" &&
    this.incentive.eligibility !== "Rejected" &&
    this.incentive.eligibility !== "Removed"
  ) {

    const bothDone =
      !!this.checklist.applicationProcess &&
      !!this.checklist.courier &&
      !this.documentPaymentExternal;
    if (bothDone && this.incentive.eligibility !== "Eligible for Processing") {
      this.incentive.eligibility = "Eligible for Processing";
      this.incentive.eligibleAt = new Date();
    } else if (!bothDone && this.incentive.eligibility === "Eligible for Processing") {
      this.incentive.eligibility = "Not Eligible";
      this.incentive.eligibleAt = null;
    }
  }
  next();
});

loanCustomerSchema.index({ staffId: 1 });
loanCustomerSchema.index({ status: 1 });
loanCustomerSchema.index({ "followup.status": 1 });
loanCustomerSchema.index({ "followup.assignedTo.employeeId": 1 });

module.exports = mongoose.model("LoanCustomer", loanCustomerSchema);