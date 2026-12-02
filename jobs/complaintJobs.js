// jobs/complaintJobs.js
// Daily SLA reminders for the complaint module (09:30 IST, once per day via JobLock).
// Thresholds come from Complaint SLA settings (admin can change them). Notifications carry only counts.
const cron = require("node-cron");
const Complaint = require("../models/Complaint");
const JobLock = require("../models/JobLock");
const { notifyAdmin } = require("../helpers/adminNotify");
const { createNotification } = require("../helpers/notificationHelper");
const { getSettings } = require("../helpers/complaintSettings");

const TZ = "Asia/Kolkata";
const OPEN = ["submitted", "under_review", "inquiry", "escalated", "reopened"];
const WORKING = ["under_review", "inquiry", "escalated", "reopened"];
const daysAgo = (n) => new Date(Date.now() - n * 86400000);
const hoursAgo = (n) => new Date(Date.now() - n * 3600000);

async function once(key) {
  try { await JobLock.create({ key }); return true; }
  catch (e) { if (e.code === 11000) return false; throw e; }
}

async function run() {
  const day = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  if (!(await once(`complaint-sla-${day}`))) return;
  const cfg = await getSettings();

  // 1) not reviewed within the acknowledge window
  const waiting = await Complaint.countDocuments({ status: "submitted", createdAt: { $lt: hoursAgo(cfg.ackHours) } });
  if (waiting) {
    notifyAdmin({ type: "complaint_reminder", title: "Complaints waiting for review",
      message: `${waiting} complaint(s) have not been reviewed for over ${cfg.ackHours} hours.`, link: "/admin/complaints", dedupeUnread: true });
  }

  // 2) close-by window (nearing = warnDays..closeDays, overdue = closeDays+)
  const overdue = await Complaint.countDocuments({ status: { $in: OPEN }, createdAt: { $lt: daysAgo(cfg.closeDays) } });
  const nearing = await Complaint.countDocuments({ status: { $in: OPEN }, createdAt: { $lt: daysAgo(cfg.warnDays), $gte: daysAgo(cfg.closeDays) } });
  if (overdue) {
    notifyAdmin({ type: "complaint_reminder", title: "Complaints overdue",
      message: `${overdue} open complaint(s) are older than ${cfg.closeDays} days.`, link: "/admin/complaints", dedupeUnread: true });
  }
  if (nearing) {
    notifyAdmin({ type: "complaint_reminder", title: "Complaints nearing deadline",
      message: `${nearing} open complaint(s) will cross ${cfg.closeDays} days soon.`, link: "/admin/complaints", dedupeUnread: true });
  }

  // 3) assigned committee members: no update for staleDays+
  const stale = await Complaint.find({
    status: { $in: WORKING }, "assignedTo.0": { $exists: true }, updatedAt: { $lt: daysAgo(cfg.staleDays) },
  }).select("+reporter.employee assignedTo").populate("assignedTo", "employee active").lean();

  const perMember = new Map();
  for (const c of stale) {
    const reporterId = c.reporter?.employee ? String(c.reporter.employee) : null;
    for (const m of c.assignedTo || []) {
      if (!m.active) continue;
      const empId = String(m.employee);
      if (empId === reporterId) continue; // a hidden reporter never gets case reminders
      perMember.set(empId, (perMember.get(empId) || 0) + 1);
    }
  }
  for (const [empId, n] of perMember) {
    await createNotification({
      recipient_id: empId, recipient_role: "employee", type: "complaint_reminder",
      title: "Complaint reminder", message: `${n} assigned complaint(s) have had no update for ${cfg.staleDays}+ days.`,
      link: "/employee/complaint-committee", dedupeUnread: true,
    });
  }
}

function start() {
  cron.schedule("30 9 * * *", () => run().catch((e) => console.error("complaintJobs failed:", e.message)), { timezone: TZ });
  console.log("✅ Complaint SLA job scheduled (daily 09:30 IST)");
}

module.exports = { start, run };