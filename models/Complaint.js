const mongoose = require("mongoose");
const S = mongoose.Schema;

const STATUSES = [
  "submitted", "under_review", "inquiry", "action_taken",
  "closed", "rejected", "escalated", "withdrawn", "reopened",
];
const CATEGORIES = [
  "harassment", "verbal_abuse", "sexual_harassment", "bullying",
  "discrimination", "retaliation", "misconduct", "other",
];
const SEVERITIES = ["low", "medium", "high", "critical"];

const complaintSchema = new S(
  {
    complaintNo: { type: String, unique: true, index: true },

    // reporter.employee is ALWAYS stored (needed for "My Complaints" + notifications)
    // but select:false → no query returns it unless explicitly asked with "+reporter.employee".
    // name / code / department are filled ONLY when the employee typed their name (disclosed).
    reporter: {
      employee: { type: S.Types.ObjectId, ref: "Employee", select: false },
      disclosed: { type: Boolean, default: false },
      name: { type: String, default: "" },
      employeeCode: { type: String, default: "" },
      department: { type: String, default: "" },
    },

    accused: [
      {
        _id: false,
        employee: { type: S.Types.ObjectId, ref: "Employee", default: null },
        name: { type: String, default: "" },
        department: { type: String, default: "" },
        designation: { type: String, default: "" },
      },
    ],

    category: { type: String, enum: CATEGORIES, required: true },
    severity: { type: String, enum: SEVERITIES, default: "medium" },
    description: { type: String, required: true },
    incidentDate: { type: Date, default: null },
    location: { type: String, default: "" },
    witnesses: { type: String, default: "" },

    evidence: [
      {
        publicId: String,
        resourceType: String, // image | video | raw (cloudinary)
        format: String,
        originalName: String,
        mime: String,
        size: Number,
        uploadedAt: { type: Date, default: Date.now },
      },
    ],

    status: { type: String, enum: STATUSES, default: "submitted", index: true },
    assignedTo: [{ type: S.Types.ObjectId, ref: "ComplaintCommittee" }],

    // internal notes — NEVER shown to the reporter
    notes: [{ text: String, byName: String, byRole: String, at: { type: Date, default: Date.now } }],

    // visibleToReporter=true entries are shown in the reporter's timeline
    timeline: [
      {
        status: String,
        action: String,
        message: { type: String, default: "" },
        visibleToReporter: { type: Boolean, default: true },
        byRole: String,
        byName: String,
        at: { type: Date, default: Date.now },
      },
    ],

    // two-way thread between the reporter and the Admin/Committee (reporter stays anonymous)
    messages: [
      {
        from: { type: String, enum: ["reporter", "team"], required: true },
        text: { type: String, required: true },
        byName: { type: String, default: "" },
        at: { type: Date, default: Date.now },
      },
    ],

        // recuse requests: reason is ADMIN-ONLY. select:false → no query returns it unless "+recusals" is asked
    recusals: {
      type: [
        {
          _id: false,
          member: { type: S.Types.ObjectId, ref: "ComplaintCommittee" },
          memberName: { type: String, default: "" },
          reason: { type: String, default: "" },
          at: { type: Date, default: Date.now },
        },
      ],
      select: false,
    },

    resolution: { type: String, default: "" },
    closedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// safety net: even if someone res.json()s a document, the hidden reporter id never leaves
complaintSchema.set("toJSON", {
  transform: (doc, ret) => {
    if (ret.reporter) delete ret.reporter.employee;
    return ret;
  },
});

complaintSchema.index({ "reporter.employee": 1, createdAt: -1 });

const Complaint = mongoose.model("Complaint", complaintSchema);
Complaint.STATUSES = STATUSES;
Complaint.CATEGORIES = CATEGORIES;
Complaint.SEVERITIES = SEVERITIES;
module.exports = Complaint;