const express = require('express');
const router = express.Router();
const DailyLog = require('../models/DailyLog');
const mongoose = require('mongoose'); 
const { isDateInPeriod, isPeriodOpen, GRACE_DAYS } = require('../helpers/kpiPeriodRules');
const auth = require("../middleware/auth");  
const hrOnly = require("../middleware/hrOnly");
const { triggerForMember } = require('../helpers/tlIncentiveEvaluator');
router.use(auth); 
router.post('/', async (req, res) => {
  try {
    const { 
      employee_id, assignment_id, kpi_item_id, 
      kpi_name, unit, value, note, log_date, period,
      program_values, extra_fields
    } = req.body;

        // 1) date must belong to the assignment's month
    if (!isDateInPeriod(log_date, period)) {
      return res.status(400).json({
        success: false,
        message: `Log date (${log_date}) is outside ${period}. Add logs only for dates in ${period}.`
      });
    }

    // 2) previous month closes GRACE_DAYS days after month end
    if (!isPeriodOpen(period)) {
      return res.status(403).json({
        success: false,
        message: `${period} logging is closed (${GRACE_DAYS}-day grace period over). Please finalize your KPI.`
      });
    }

    // ✅ AUTO-FIX: If assignment_id missing, find active assignment
    let finalAssignmentId = assignment_id;
    if (!finalAssignmentId) {
      const KpiAssignment = require('../models/KpiAssignment');
      const assignment = await KpiAssignment.findOne({
        employee_id: new mongoose.Types.ObjectId(employee_id),
        period: period,
        status: { $in: ['active', 'completed'] }
      });
      if (assignment) {
        finalAssignmentId = assignment._id;
      }
    }

    const log = new DailyLog({
      employee_id, 
      assignment_id: finalAssignmentId,  // ✅ Use fixed assignment_id
      kpi_item_id,
      kpi_name, unit, value, note, log_date, period,
      program_values: program_values || {},
      extra_fields: extra_fields || {}
    });
    await log.save();
    triggerForMember(log.employee_id, log.period);

    res.status(201).json({ success: true, data: log });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// GET /api/daily-logs/:employeeId/:assignmentId — Get all logs for assignment
router.get('/:employeeId/:assignmentId', async (req, res) => {
  try {
    const filter = {
      employee_id: req.params.employeeId,
      assignment_id: req.params.assignmentId,
    };
    // Employee side calls without ?includeDeleted → deleted logs hidden
    // HR side calls with ?includeDeleted=true → deleted logs visible (with badge)
    if (req.query.includeDeleted !== 'true') {
      filter.isDeleted = { $ne: true };
    }
    const logs = await DailyLog.find(filter).sort({ log_date: -1 });

    res.json({ success: true, data: logs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/daily-logs/totals/:employeeId/:assignmentId — Get total per KPI
router.get('/totals/:employeeId/:assignmentId', async (req, res) => {
  try {
    const logs = await DailyLog.find({
      employee_id: req.params.employeeId,
      assignment_id: req.params.assignmentId,
      isDeleted: { $ne: true },
    });

    // Sum values per kpi_item_id
    const totals = {}; 
    logs.forEach(log => {
      if (!totals[log.kpi_item_id]) totals[log.kpi_item_id] = 0;
      totals[log.kpi_item_id] += log.value;
    });

    res.json({ success: true, data: totals });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/daily-logs/:id — Delete a log entry
router.delete('/:id', async (req, res) => {
  try {
    const log = await DailyLog.findById(req.params.id);
    if (!log) return res.status(404).json({ success: false, message: 'Log not found' });

    const diffHours = (new Date() - new Date(log.createdAt)) / (1000 * 60 * 60);
      if (diffHours > 24 && !log.isUnlocked) {
  return res.status(403).json({ success: false, message: 'Delete not allowed after 24 hours' });
}
    if (!isPeriodOpen(log.period) && !log.isUnlocked) {
      return res.status(403).json({ success: false, message: `${log.period} is closed. Delete not allowed.` });
    }

    await DailyLog.findByIdAndUpdate(req.params.id, {
      $set: {
        isDeleted: true,
        deletedAt: new Date(),
        deletedValue: log.value,
        deletedNote: log.note,
      },
    });
        triggerForMember(log.employee_id, log.period);
    res.json({ success: true, message: 'Log deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});


router.put('/:id', async (req, res) => {
  try {
    const log = await DailyLog.findById(req.params.id);
    if (!log) return res.status(404).json({ success: false, message: 'Log not found' });

    const diffHours = (new Date() - new Date(log.createdAt)) / (1000 * 60 * 60);
    if (diffHours > 24 && !log.isUnlocked) {
  return res.status(403).json({ success: false, message: 'Edit not allowed after 24 hours' });
}

 if (!isPeriodOpen(log.period) && !log.isUnlocked) {
      return res.status(403).json({ success: false, message: `${log.period} is closed. Edit not allowed.` });
    }

    const historyEntry = {
      oldValue: log.value,
      newValue: req.body.value,
      oldNote: log.note,
      newNote: req.body.note,
      editedAt: new Date()
    };

    const updated = await DailyLog.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          value: req.body.value,
          note: req.body.note,
          isEdited: true,
          updatedAt: new Date()
        },
        $push: { editHistory: historyEntry }
      },
      { new: true }
    );

      triggerForMember(log.employee_id, log.period);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── HR Unlock ──
router.patch('/:id/unlock', auth, hrOnly, async (req, res) => {
  try {
    const log = await DailyLog.findById(req.params.id);
    if (!log) return res.status(404).json({ success: false, message: 'Log not found' });

    const updated = await DailyLog.findByIdAndUpdate(
      req.params.id,
      { $set: { isUnlocked: true, unlockedAt: new Date(), unlockedBy: req.body.unlockedBy || 'HR' } },
      { new: true }
    );
    res.json({ success: true, data: updated, message: 'Log unlocked' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── HR Re-lock (optional) ──
router.patch('/:id/lock', auth, hrOnly, async (req, res) => {
  try {
    const log = await DailyLog.findById(req.params.id);
    if (!log) return res.status(404).json({ success: false, message: 'Log not found' });

    const updated = await DailyLog.findByIdAndUpdate(
      req.params.id,
      { $set: { isUnlocked: false, unlockedAt: null, unlockedBy: null } },
      { new: true }
    );
    res.json({ success: true, data: updated, message: 'Log re-locked' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;