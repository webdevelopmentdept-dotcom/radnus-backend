// jobs/pipJob.js  checks for PIP alerts every morning (and once shortly after the server starts)
const cron = require('node-cron');
const { runEvaluation } = require('../helpers/pipEvaluator');

let running = false;
const run = async (why) => {
  if (running) return;
  running = true;
  try {
    const r = await runEvaluation();
    if (r.created) console.log(`[pip] ${why}: ${r.created} new alert(s)`);
  } catch (e) { console.error(`PIP job (${why}) failed:`, e.message); }
  finally { running = false; }
};

function start() {
  cron.schedule('0 9 * * *', () => run('cron'), { timezone: 'Asia/Kolkata' });
  setTimeout(() => run('startup'), 40 * 1000);
  console.log('✅ PIP alert job scheduled (daily 09:00 IST)');
}

module.exports = { start };