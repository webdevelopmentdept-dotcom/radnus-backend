const mongoose = require("mongoose");

const notificationSchema = new mongoose.Schema({
  recipient_id: {
    type: String,  // ✅ ObjectId → String-ஆ மாத்து
    required: false
  },
  recipient_role: { type: String, enum: ["employee", "hr", "admin"], required: true },

  // ✅ Types matching your existing frontend TYPE_META
  type: {
    type: String,
    enum: [
      // HR types
      "leave", "employee", "document", "system",
      // Employee types  
      "hr", "attendance", "salary", "announcement",
      // Common
      "general", "kpi_assigned", "review_done",
      "leave_approved", "leave_rejected", "team_assigned",
      "employee_activated", "new_applicant", "new_internship",
      "hr_message", "incentive_assigned", "incentive_review", "incentive_approved", "incentive_rejected", "incentive_paid",
      "hr_message_sent", "leave_tl_review", "leave_tl_decision", "loan_followup", "loan_application",
     "incentive_removed", "award_published", "admin_award", "admin_connect", "admin_lead", "admin_applicant",
      "admin_admission","admin_distributor" , "work_task", "work_reminder",
       "complaint_new", "complaint_status", "complaint_assigned", "complaint_message", "complaint_reminder"
    ],
    default: "general"
  },

  title: { type: String, required: true },
  message: { type: String, required: true },
  link: { type: String, default: "" },
  isRead: { type: Boolean, default: false },

}, { timestamps: true });

notificationSchema.index({ recipient_id: 1, isRead: 1 });

// ── Web Push hook ─────────────────────────────────────────────
// Every notification created anywhere in the app (Notification.create,
// new Notification().save(), insertMany) automatically triggers a browser push.
const { sendPushForNotification } = require("../services/pushService");

notificationSchema.pre("save", function () {
  this.$locals.wasNew = this.isNew;
});

notificationSchema.post("save", function (doc) {
  if (doc.$locals && doc.$locals.wasNew) sendPushForNotification(doc);
});

notificationSchema.post("insertMany", function (docs) {
  (docs || []).forEach((d) => sendPushForNotification(d));
});

module.exports = mongoose.model("Notification", notificationSchema);