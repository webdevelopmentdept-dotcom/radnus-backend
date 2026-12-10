// hrms-backend/routes/adminTelecallerReportRoutes.js   (NEW FILE)
// Admin (HRMS login) -> inga varum -> inga irundhu billing backend-ai key-oda call pannum.
// Browser-ku billing URL / key theriyaadhu.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const adminOnly = require("../middleware/adminOnly");

const BASE = (process.env.BILLING_API_URL || "").replace(/\/+$/, "");   // e.g. https://billing-api.radnus.in
const KEY = process.env.BILLING_INTEGRATION_KEY || "";

async function callBilling(path, query) {
  if (!BASE || !KEY) {
    const e = new Error("Billing integration not configured (BILLING_API_URL / BILLING_INTEGRATION_KEY)");
    e.status = 500;
    throw e;
  }
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== ""))
  ).toString();

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(`${BASE}/api/integration${path}${qs ? `?${qs}` : ""}`, {
      headers: { "x-api-key": KEY },
      signal: ctrl.signal,
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(body.message || `Billing server error (${r.status})`);
      e.status = r.status === 401 ? 502 : r.status;   // key problem-ai browser-ku 401-aa kaatta vendaam (login logout aagidum)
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

router.get("/", auth, adminOnly, async (req, res) => {
  try {
    const { from, to, storeId } = req.query;
    res.json(await callBilling("/telecaller-report", { from, to, storeId }));
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
});

router.get("/entries", auth, adminOnly, async (req, res) => {
  try {
    const { telecallerId, from, to, storeId } = req.query;
    res.json(await callBilling("/telecaller-report/entries", { telecallerId, from, to, storeId }));
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
});

module.exports = router;