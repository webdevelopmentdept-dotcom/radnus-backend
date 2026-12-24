// routes/kpiClassification.js
// GET  = anybody logged in (employees need the labels on their own screens)
// PUT  = HR / admin only, changes the bands for new calculations from now on
const express = require('express');
const router = express.Router();
const KpiClassificationConfig = require('../models/KpiClassificationConfig');
const { DEFAULT_LEVELS, getLevels, clearCache } = require('../helpers/kpiClassification');
const auth = require('../middleware/auth');
const hrOnly = require('../middleware/hrOnly');

const HEX = /^#[0-9a-fA-F]{6}$/;
const canEdit = (req) => ['hr', 'admin'].includes(req.user?.role);

router.get('/', auth, async (req, res) => {
  try {
    const levels = await getLevels();
    const doc = await KpiClassificationConfig.findOne({ key: 'main' }).select('updated_by_name updatedAt').lean();
    res.json({
      success: true,
      data: { levels, updated_by_name: doc?.updated_by_name || '', updatedAt: doc?.updatedAt || null },
      can_edit: canEdit(req),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/', auth, hrOnly, async (req, res) => {
  try {
    const incoming = req.body?.levels;
    const fixedKeys = DEFAULT_LEVELS.map(l => l.key);

    if (!Array.isArray(incoming) || incoming.length !== fixedKeys.length) {
      return res.status(400).json({ success: false, message: `Exactly ${fixedKeys.length} levels are required` });
    }
    const clean = [];
    for (let i = 0; i < fixedKeys.length; i++) {
      const l = incoming[i] || {};
      const label = String(l.label || '').trim();
      const min = Number(l.min);
      if (l.key !== fixedKeys[i]) return res.status(400).json({ success: false, message: 'Level order or keys cannot be changed' });
      if (!label || label.length > 40) return res.status(400).json({ success: false, message: `Level ${i + 1}: label is required (max 40 characters)` });
      if (!Number.isFinite(min) || min < 0 || min > 100) return res.status(400).json({ success: false, message: `${label}: minimum % must be between 0 and 100` });
      if (!HEX.test(l.color || '') || !HEX.test(l.bg || '')) return res.status(400).json({ success: false, message: `${label}: colours must look like #1a2b3c` });
      clean.push({ key: l.key, label, min, color: l.color, bg: l.bg });
    }
    for (let i = 1; i < clean.length; i++) {
      if (clean[i].min >= clean[i - 1].min) {
        return res.status(400).json({ success: false, message: `${clean[i - 1].label} must start at a higher % than ${clean[i].label}` });
      }
    }
    if (clean[clean.length - 1].min !== 0) {
      return res.status(400).json({ success: false, message: `${clean[clean.length - 1].label} must start at 0% so every score has a level` });
    }

    const saved = await KpiClassificationConfig.findOneAndUpdate(
      { key: 'main' },
      { $set: { levels: clean, updated_by_name: req.user?.name || req.user?.email || '' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    clearCache();
    res.json({ success: true, data: { levels: saved.levels, updated_by_name: saved.updated_by_name, updatedAt: saved.updatedAt }, can_edit: true });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

module.exports = router;