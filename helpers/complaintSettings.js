const ComplaintSettings = require("../models/ComplaintSettings");

const DEFAULTS = { ackHours: 24, warnDays: 75, closeDays: 90, staleDays: 7 };
let cache = null;
let cachedAt = 0;

async function getSettings() {
  if (cache && Date.now() - cachedAt < 30_000) return cache;
  const doc = await ComplaintSettings.findOne({ key: "default" }).lean();
  cache = {
    ackHours: doc?.ackHours ?? DEFAULTS.ackHours,
    warnDays: doc?.warnDays ?? DEFAULTS.warnDays,
    closeDays: doc?.closeDays ?? DEFAULTS.closeDays,
    staleDays: doc?.staleDays ?? DEFAULTS.staleDays,
  };
  cachedAt = Date.now();
  return cache;
}

const clearSettingsCache = () => { cache = null; };

module.exports = { getSettings, clearSettingsCache, DEFAULTS };