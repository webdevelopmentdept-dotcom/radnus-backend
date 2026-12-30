const mongoose = require("mongoose");

const employeeSchema = new mongoose.Schema({
  employeeId: { type: String, unique: true },

  name: String,
  email: { type: String, unique: true },
  password: String,

  mobile: {
    type: String,
    unique: true
  },

  altMobile: { type: String, default: "" },
  dob: { type: String, default: "" },
  address: { type: String, default: "" },

  department: String,
  designation: String,

  essl_id: {
    type: String,
    default: null,
  },

  staffType: {
    type: String,
    enum: ["hrms", "machine_staff"],
    default: "hrms",
  },

  documentsCompleted: {
    type: Boolean,
    default: false
  },

  status: {
    type: String,
    enum: ["pending", "admin_pending", "approved", "rejected", "relieved", "fired", "active"],
    default: "pending"
  },

  shift: {
    start: { type: String, default: "10:00" },
    end: { type: String, default: "19:00" },
  },

  exitType: { type: String, enum: ['relieved', 'fired', null], default: null },
  accessDeactivated: { type: Boolean, default: false },

  // ── Exit details ──
  relievingDate: { type: Date, default: null },
  exitCategory: { type: String, enum: ['resigned', 'terminated', 'contract_end', 'retired', 'other', null], default: null },
  exitReason: { type: String, default: "" },
  noticePeriodServed: { type: Boolean, default: null },
  rehireEligible: { type: Boolean, default: null },
  relievedAt: { type: Date, default: null },

  // ── Exit clearance ──
  clearance: {
    assets: [{
      _id: false,
      name: { type: String, required: true },
      status: { type: String, enum: ['returned', 'pending', 'na', null], default: null },
      remarks: { type: String, default: "" },
    }],
    settlementStatus: { type: String, enum: ['pending', 'processed', 'paid', null], default: null },
    settlementAmount: { type: Number, default: null },
    settlementDate: { type: Date, default: null },
    settlementRemarks: { type: String, default: "" },
    updatedAt: { type: Date, default: null },
  },

  canManageProducts: { type: Boolean, default: false },

  // ── Work Mode (WFH) ──
  workMode: { type: String, enum: ["office", "wfh", "hybrid"], default: "office" },
  wfhFrom: { type: String, default: "" },   // "YYYY-MM-DD"
  wfhTo: { type: String, default: "" },   // "" = end date illa
  wfhDays: [{ type: String }],              // hybrid: ["Mon","Wed"]
  wfhReason: { type: String, default: "" },
  wfhApprovedBy: { type: String, default: "" },

  canManageLoanProcess: { type: Boolean, default: false },
  isLoanProcessHead: { type: Boolean, default: false },
  loanProcessReportAccess: { type: Boolean, default: false },
  canApproveLoanIncentive: { type: Boolean, default: false },
  canViewSalaryStatement: { type: Boolean, default: false }, // Salary Statement - Account person
  canManageLoanFollowup: { type: Boolean, default: false },
  canManageAdmission: { type: Boolean, default: false },
  admissionReportAccess: { type: Boolean, default: false },
  canManageSales: { type: Boolean, default: false },
  salesReportAccess: { type: Boolean, default: false },
  canManageDistributor: { type: Boolean, default: false },
  distributorReportAccess: { type: Boolean, default: false },

  remarks: {
    type: String,
    default: ""
  },

  hrRemarks: {
    type: String,
    default: ""
  },

  mdRemarks: {
    type: String,
    default: ""
  },

  reuploaded: {
    type: Boolean,
    default: false
  },

  profileImage: { type: String, default: "" },

  resetPasswordToken: { type: String, default: null },
  resetPasswordExpiry: { type: Number, default: null },

  leadershipTrack: {
    stage: { type: Number, min: 1, max: 5, default: null },
    stageLabel: { type: String, default: "" },
    targetRole: { type: String, default: "" },
    timeline: { type: String, default: "" },
    focusAreas: [{ type: String }],
    expectedOutput: { type: String, default: "" },
    enrolledAt: { type: Date },
    isHiPo: { type: Boolean, default: false },
  },

  mentor: {
    name: { type: String, default: "" },
    designation: { type: String, default: "" },
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
    lastSessionDate: { type: Date },
    nextSessionDate: { type: Date },
  },

  kpis: [
    {
      metric: { type: String },
      target: { type: String },
      frequency: { type: String },
      current: { type: String, default: "" },
      status: { type: String, enum: ["on_track", "at_risk", "achieved"], default: "on_track" },
    }
  ],

  leadershipProgress: [
    {
      date: { type: Date, default: Date.now },
      note: { type: String },
      addedBy: { type: String },
      type: { type: String, enum: ["mentorship", "rotation", "training", "assessment", "milestone"], default: "milestone" },
    }
  ],

}, {
  timestamps: true
});

module.exports = mongoose.model("Employee", employeeSchema);