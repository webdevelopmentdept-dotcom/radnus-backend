// jobs/achieversJob.js  keeps this year's Achievers' Club numbers fresh (every night, and once after the server starts)
const cron = require('node-cron');
const { refreshYear } = require('../helpers/achieversEngine');
const AchieversAssessment = require('../models/AchieversAssessment');
const { createNotification } = require('../helpers/notificationHelper');

let running = false;
const run = async (why) => {
  if (running) return;
  running = true;
  try {
    const year = new Date().getFullYear();
    // January to March: keep last year fresh too (December reviews come in late)
    const years = new Date().getMonth() < 3 ? [year - 1, year] : [year];
    let milestones = 0;
    for (const y of years) milestones += (await refreshYear(y)).milestones;
    // HR reminder: employees who meet every KPI rule but whose HR verification is still open
    const waiting = await AchieversAssessment.countDocuments({ year: { $in: years }, status: 'tracking', auto_eligible: true, member_eligible: false });
    if (waiting > 0) {
      await createNotification({ recipient_id: 'hr_admin_001', recipient_role: 'hr', type: 'general', title: "Achievers' Club: membership qualification pending",
        message: `${waiting} employee${waiting > 1 ? 's' : ''} meet the KPI rules and wait for HR verification.`, link: '/hr/dashboard/performance/achievers', dedupeUnread: true });
    }
    if (milestones) console.log(`[achievers] ${why}: ${milestones} new milestone(s)`);
  } catch (e) { console.error(`Achievers job (${why}) failed:`, e.message); }
  finally { running = false; }
};

function start() {
  cron.schedule('30 2 * * *', () => run('cron'), { timezone: 'Asia/Kolkata' });
  setTimeout(() => run('startup'), 70 * 1000);
  console.log("✅ Achievers' Club job scheduled (daily 02:30 IST)");
}

module.exports = { start };