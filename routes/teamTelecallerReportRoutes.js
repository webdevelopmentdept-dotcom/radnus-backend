// hrms-backend/routes/teamTelecallerReportRoutes.js   (NEW FILE)
// Team Lead login -> avar team members-oda billing telecaller report mattum.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const Employee = require("../models/Employee");
const KpiLeaderMapping = require("../models/KpiLeaderMapping");

const BASE = (process.env.BILLING_API_URL || "").replace(/\/+$/, "");
const KEY = process.env.BILLING_INTEGRATION_KEY || "";

async function callBilling(path, query) {
  if (!BASE || !KEY) {
    const e = new Error("Billing integration not configured");
    e.status = 500;
    throw e;
  }
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined && v !== null))
  ).toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(`${BASE}/api/integration${path}?${qs}`, { headers: { "x-api-key": KEY }, signal: ctrl.signal });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(body.message || `Billing server error (${r.status})`);
      e.status = r.status === 401 ? 502 : r.status;
      throw e;
    }
    return body;
  } catch (err) {
    if (err.name === "AbortError") { err.message = "Billing server timeout"; err.status = 504; }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* Indha TL-oda team members -> billing username list.
   MATCH RULE: billing telecaller username  ==  HRMS Employee ID  (or  mobile number). */
async function teamUsernames(leaderId) {
  const maps = await KpiLeaderMapping.find({ leader_id: leaderId, isActive: true }).select("member_ids").lean();
  const ids = [...new Set(maps.flatMap((m) => m.member_ids.map(String)))].filter((i) => i !== String(leaderId));
  if (!ids.length) return { isLeader: maps.length > 0, usernames: [] };

  const emps = await Employee.find({ _id: { $in: ids }, exitType: { $nin: ["relieved", "fired"] } })
    .select("employeeId mobile").lean();
  const names = new Set();
  for (const e of emps) {
    if (e.employeeId) names.add(String(e.employeeId).trim());
    const m = String(e.mobile || "").replace(/\D/g, "").slice(-10);
    if (m.length === 10) names.add(m);
  }
  return { isLeader: true, usernames: [...names] };
}

router.get("/", auth, async (req, res) => {
  try {
    const { isLeader, usernames } = await teamUsernames(req.user.id);
    if (!isLeader) return res.status(403).json({ message: "Team Lead access only" });
    if (!usernames.length) return res.json({ rows: [], totals: { entries: 0, draft: 0, awaiting: 0, completed: 0, cancelled: 0, conversion: 0 } });
    const { from, to } = req.query;
    res.json(await callBilling("/telecaller-report", { from, to, usernames: usernames.join(",") }));
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
});

router.get("/entries", auth, async (req, res) => {
  try {
    const { isLeader, usernames } = await teamUsernames(req.user.id);
    if (!isLeader) return res.status(403).json({ message: "Team Lead access only" });
    const { telecallerId, from, to } = req.query;
    res.json(await callBilling("/telecaller-report/entries", { telecallerId, from, to, usernames: usernames.join(",") }));
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
});

module.exports = router;