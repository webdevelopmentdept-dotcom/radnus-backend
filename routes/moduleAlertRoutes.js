// routes/moduleAlertRoutes.js
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const ModuleAlert = require('../models/ModuleAlert');
const auth = require('../middleware/auth');
const hrOnly = require('../middleware/hrOnly');

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const isId = (v) => mongoose.isValidObjectId(v);
// calendar day number in India time
const dayNo = (d) => Math.floor((new Date(d).getTime() + 5.5 * 3600000) / 86400000);
const daysSince = (d) => dayNo(Date.now()) - dayNo(d);

/* employee: alerts not yet viewed */
router.get('/my', auth, async (req, res) => {
  try {
    if (!isId(req.user?.id)) return res.json({ success: true, data: [] });
    const list = await ModuleAlert.find({ active: true, viewed_by: { $ne: req.user.id } })
      .select('title message link start_date').sort({ start_date: -1 }).lean();
    const data = list.map((a) => ({ ...a, days: daysSince(a.start_date) })).filter((a) => a.days >= 0);
    res.json({ success: true, data });
  } catch (e) { fail(res, 500, e.message); }
});

router.post('/:id/view', auth, async (req, res) => {
  try {
    if (!isId(req.user?.id) || !isId(req.params.id)) return fail(res, 400, 'Invalid request');
    await ModuleAlert.updateOne({ _id: req.params.id }, { $addToSet: { viewed_by: req.user.id } });
    res.json({ success: true });
  } catch (e) { fail(res, 500, e.message); }
});

/* HR */
router.get('/', auth, hrOnly, async (req, res) => {
  try {
    const list = await ModuleAlert.find().sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: list.map(({ viewed_by, ...a }) => ({ ...a, views: viewed_by.length, days: daysSince(a.start_date) })) });
  } catch (e) { fail(res, 500, e.message); }
});

router.post('/', auth, hrOnly, async (req, res) => {
  try {
    const { title, message, link, start_date } = req.body || {};
    if (!String(title || '').trim()) return fail(res, 400, 'Title is required');
    if (!String(link || '').startsWith('/employee/')) return fail(res, 400, 'Select a module');
    const start = start_date ? new Date(`${start_date}T12:00:00+05:30`) : new Date();
    if (Number.isNaN(start.getTime())) return fail(res, 400, 'Invalid start date');
    const data = await ModuleAlert.create({ title, message, link, start_date: start, created_by_name: req.user.name || req.user.email || 'HR' });
    res.json({ success: true, data });
  } catch (e) { fail(res, 500, e.message); }
});

router.post('/:id/stop', auth, hrOnly, async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, 'Invalid id');
    await ModuleAlert.updateOne({ _id: req.params.id }, { $set: { active: false } });
    res.json({ success: true });
  } catch (e) { fail(res, 500, e.message); }
});

module.exports = router;