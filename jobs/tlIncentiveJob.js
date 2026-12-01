// jobs/tlIncentiveJob.js
// Safety net for the Team Lead incentive: re-checks every open month regularly,
// so changes that do not go through the daily-log API (KPI/assignment edits, team edits,
// unlocked logs, ...) are picked up as well.  Live triggers on daily logs do the fast path.
const cron = require('node-cron');
const { evaluateOpenPeriods } = require('../helpers/tlIncentiveEvaluator');

let running = false;
const run = async (why) => {
  if (running) return;
  running = true;
  try { await evaluateOpenPeriods(); }
  catch (e) { console.error(`TL incentive job (${why}) failed:`, e.message); }
  finally { running = false; }
};

function start() {
  cron.schedule('*/30 * * * *', () => run('cron'), { timezone: 'Asia/Kolkata' });
  setTimeout(() => run('startup'), 20 * 1000);
  console.log('✅ TL incentive job scheduled (every 30 min)');
}

module.exports = { start };