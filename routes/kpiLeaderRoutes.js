const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const KpiLeaderMapping = require('../models/KpiLeaderMapping');
const KpiAssignment = require('../models/KpiAssignment');
const Employee = require('../models/Employee');
const LeaveRequest = require('../models/LeaveRequest');
const DailyLog = require('../models/DailyLog');
const { createNotification } = require('../helpers/notificationHelper');

const hrOnly = (req, res, next) => {
  if (req.user && ['hr', 'admin'].includes(req.user.role)) return next();
  return res.status(403).json({ success: false, message: 'HR only' });
};

// one member -> only one active leader
async function findConflicts(memberIds, ignoreId) {
  const q = { isActive: true, member_ids: { $in: memberIds } };
  if (ignoreId) q._id = { $ne: ignoreId };
  return KpiLeaderMapping.find(q).populate('leader_id', 'name');
}

// permissions: missing / undefined = allowed (so old mappings keep working)
const normPerms = (p = {}) => ({
  kpi_view: p.kpi_view !== false,
  leave_approval: p.leave_approval !== false,
});

// keep only valid entries of people who are really in the team
const cleanLevels = (levels, memberIds) => {
  const ok = new Set(memberIds.map(String));
  const map = new Map();
  (Array.isArray(levels) ? levels : []).forEach(l => {
    const id = String(l?.member_id || '');
    if (ok.has(id) && ['senior', 'junior'].includes(l?.level)) map.set(id, l.level);
  });
  return map;
};

// If a leader loses leave-approval (or a member / the whole team is removed),
// leave requests still waiting at the Team Lead stage go straight to HR so they never get stuck.
async function forwardPendingToHr(leaderId, memberIds) {
  const q = { tl_approver_id: leaderId, current_stage: 'team_lead', status: 'pending' };
  if (memberIds && memberIds.length) q.employee_id = { $in: memberIds };
  await LeaveRequest.updateMany(q, {
    $set: {
      current_stage: 'hr',
      tl_status: 'not_required',
      tl_approver_id: null,
      tl_remark: 'Team Lead no longer assigned - forwarded to HR',
    },
  });
}

// Notify the new Team Lead (optional) + the newly added members
async function notifyTeam({ leaderId, memberIds, teamSize, notifyLeader }) {
  try {
    const leader = await Employee.findById(leaderId).select('name');
    const leaderName = leader?.name || 'Your Team Lead';
    if (notifyLeader) {
      await createNotification({
        recipient_id: String(leaderId),
        recipient_role: 'employee',
        type: 'team_assigned',
        title: 'You are now a Team Lead 👥',
        message: `You are now Team Lead of ${teamSize} member${teamSize === 1 ? '' : 's'}.`,
        link: '/employee/dashboard',
      });
    }
    for (const id of memberIds) {
      await createNotification({
        recipient_id: String(id),
        recipient_role: 'employee',
        type: 'team_assigned',
        title: 'Your Team Lead 👥',
        message: `${leaderName} is now your Team Lead.`,
        link: '/employee/dashboard',
      });
    }
  } catch (e) {
    console.error('notifyTeam failed:', e.message);
  }
}

/* ───────────── LEADER SIDE (employee token) ───────────── */

// GET /api/kpi-leader/me  -> sidebar: show "My Team KPI" menu?
router.get('/me', auth, async (req, res) => {
  try {
    // a leader can have more than one team -> merge them
    const ms = await KpiLeaderMapping.find({ leader_id: req.user.id, isActive: true });
    const memberSet = new Set(ms.flatMap(x => x.member_ids.map(String)));
    res.json({
      success: true,
      isLeader: ms.length > 0,
      kpiAccess: ms.some(x => x.permissions?.kpi_view !== false),
      leaveAccess: ms.some(x => x.permissions?.leave_approval !== false),
      teamSize: memberSet.size,
      teamName: ms.map(x => x.teamName).filter(Boolean).join(', '),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/kpi-leader/my-team  -> dashboard "My Team" card (leader only)
router.get('/my-team', auth, async (req, res) => {
  try {
    const ms = await KpiLeaderMapping.find({ leader_id: req.user.id, isActive: true })
      .populate('member_ids', 'name designation department profileImage status exitType accessDeactivated');
    if (!ms.length) return res.json({ success: true, isLeader: false });

    // one leader can have several teams -> merge members (a member is in only one team)
    const isActiveMember = e => e && String(e._id) !== String(req.user.id) && !e.exitType && !e.accessDeactivated;
    const seen = new Set();
    const members = ms.flatMap(x => x.member_ids).filter(e => {
      if (!isActiveMember(e) || seen.has(String(e._id))) return false;
      seen.add(String(e._id));
      return true;
    });
    const pendingLeaveCount = await LeaveRequest.countDocuments({
      tl_approver_id: req.user.id, current_stage: 'team_lead', status: 'pending',
    });

    res.json({
      success: true,
      isLeader: true,
      teamName: ms.map(x => x.teamName).filter(Boolean).join(', '),
      teams: ms.map(x => ({
        _id: x._id,
        teamName: x.teamName || '',
        size: x.member_ids.filter(isActiveMember).length,
      })),
      teamSize: members.length,
      permissions: {
        kpi_view: ms.some(x => x.permissions?.kpi_view !== false),
        leave_approval: ms.some(x => x.permissions?.leave_approval !== false),
      },
      members: members.map(e => ({
        _id: e._id, name: e.name, designation: e.designation,
        department: e.department, profileImage: e.profileImage,
      })),
      pendingLeaveCount,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/kpi-leader/my-leader  -> dashboard "Your Team Lead" card (team member)
router.get('/my-leader', auth, async (req, res) => {
  try {
    const m = await KpiLeaderMapping.findOne({ isActive: true, member_ids: req.user.id })
      .populate('leader_id', 'name designation department profileImage');
    if (!m || !m.leader_id) return res.json({ success: true, hasLeader: false });
    res.json({
      success: true,
      hasLeader: true,
      leader: m.leader_id,
      teamName: m.teamName || '',
      leaveApproval: m.permissions?.leave_approval !== false,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/kpi-leader/team-assignments?employeeId=optional
router.get('/team-assignments', auth, async (req, res) => {
  try {
    const all = await KpiLeaderMapping.find({ leader_id: req.user.id, isActive: true })
      .populate('member_ids', 'name email department designation');
    if (!all.length) return res.status(403).json({ success: false, message: 'Not a team leader' });
    // only teams where KPI view is enabled
    const ms = all.filter(x => x.permissions?.kpi_view !== false);
    if (!ms.length) {
      return res.status(403).json({ success: false, message: 'KPI access is not enabled for your team' });
    }

    // leader's own KPI is excluded; members of all KPI-enabled teams are merged
    const seen = new Set();
    const members = ms.flatMap(x => x.member_ids).filter(e => {
      if (!e || String(e._id) === String(req.user.id) || seen.has(String(e._id))) return false;
      seen.add(String(e._id));
      return true;
    });
    let ids = members.map(e => String(e._id));

    if (req.query.employeeId) {
      if (!ids.includes(req.query.employeeId)) {
        return res.status(403).json({ success: false, message: 'Not your team member' });
      }
      ids = [req.query.employeeId];
    }

    const data = await KpiAssignment.find({ employee_id: { $in: ids } })
      .populate('employee_id', 'name email department designation')
      .populate('template_id', 'template_name role department')
      .populate('month_version_id', 'month month_status kpi_items')
      .sort({ createdAt: -1 });

    res.json({ success: true, members, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/kpi-leader/team-logs/:assignmentId
// -> daily logs of one team member's KPI assignment (view only, leader's team members only)
router.get('/team-logs/:assignmentId', auth, async (req, res) => {
  try {
    const all = await KpiLeaderMapping.find({ leader_id: req.user.id, isActive: true });
    if (!all.length) return res.status(403).json({ success: false, message: 'Not a team leader' });
    const ms = all.filter(x => x.permissions?.kpi_view !== false);
    if (!ms.length) {
      return res.status(403).json({ success: false, message: 'KPI access is not enabled for your team' });
    }

    const a = await KpiAssignment.findById(req.params.assignmentId).select('employee_id');
    if (!a) return res.status(404).json({ success: false, message: 'Assignment not found' });

    const empId = String(a.employee_id);
    const isMember = ms.some(x => x.member_ids.map(String).includes(empId)) && empId !== String(req.user.id);
    if (!isMember) return res.status(403).json({ success: false, message: 'Not your team member' });

    const logs = await DailyLog.find({ employee_id: a.employee_id, assignment_id: a._id })
      .sort({ log_date: -1, createdAt: -1 });

    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/* ───────────── HR SIDE ───────────── */

// GET /api/kpi-leader  -> all mappings
router.get('/', auth, hrOnly, async (req, res) => {
  try {
    const data = await KpiLeaderMapping.find({ isActive: true })
      .populate('leader_id', 'name email department designation')
      .populate('member_ids', 'name email department designation')
      .sort({ createdAt: -1 });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/kpi-leader/suggested-leaders -> designation says TL, but no team yet
router.get('/suggested-leaders', auth, hrOnly, async (req, res) => {
  try {
    const mapped = await KpiLeaderMapping.find({ isActive: true }).distinct('leader_id');
    const data = await Employee.find({
      _id: { $nin: mapped },
      designation: { $regex: /(team\s*lead|team\s*leader|\bTL\b)/i },
      status: { $in: ['approved', 'active'] },
      exitType: null,
    }).select('name email department designation');
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/kpi-leader  { leader_id, member_ids[] }
router.post('/', auth, hrOnly, async (req, res) => {
  try {
    const { leader_id } = req.body;
    const member_ids = [...new Set(req.body.member_ids || [])].filter(id => id !== leader_id);
    const permissions = normPerms(req.body.permissions);
    const teamName = String(req.body.teamName || '').trim();
    if (!teamName) {
      return res.status(400).json({ success: false, message: 'Team name required' });
    }
    if (teamName.length > 60) {
      return res.status(400).json({ success: false, message: 'Team name must be 60 characters or less' });
    }
    if (!leader_id || !member_ids.length) {
      return res.status(400).json({ success: false, message: 'Leader and at least 1 member required' });
    }
    if (!permissions.kpi_view && !permissions.leave_approval) {
      return res.status(400).json({ success: false, message: 'Select at least one access (KPI view / Leave approval)' });
    }
       // a leader may have several teams, but each team name must be different
    if (await KpiLeaderMapping.findOne({ leader_id, isActive: true, teamName })) {
      return res.status(409).json({ success: false, message: 'This leader already has a team with this name. Use a different name or Edit.' });
    }
    const conflicts = await findConflicts(member_ids);
    if (conflicts.length) {
      return res.status(409).json({ success: false, message: 'Some members are already under another leader' });
    }
    const levelMap = cleanLevels(req.body.member_levels, member_ids);
    const unmarked = member_ids.filter(id => !levelMap.has(String(id)));
    if (unmarked.length) {
      return res.status(400).json({ success: false, message: 'Mark every team member as Senior or Junior' });
    }
    const member_levels = member_ids.map(id => ({ member_id: id, level: levelMap.get(String(id)) }));
    const doc = await KpiLeaderMapping.create({ leader_id, teamName, member_ids, permissions, member_levels });
    await notifyTeam({ leaderId: leader_id, memberIds: member_ids, teamSize: member_ids.length, notifyLeader: true });
    res.json({ success: true, data: doc });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// PUT /api/kpi-leader/:id  { member_ids[] }
router.put('/:id', auth, hrOnly, async (req, res) => {
  try {
    const m = await KpiLeaderMapping.findById(req.params.id);
    if (!m) return res.status(404).json({ success: false, message: 'Not found' });

    // teamName optional on edit (old teams have none); if sent, must not be blank
    let teamName = m.teamName || '';
    if (req.body.teamName !== undefined) {
      teamName = String(req.body.teamName || '').trim();
      if (!teamName) return res.status(400).json({ success: false, message: 'Team name required' });
      if (teamName.length > 60) return res.status(400).json({ success: false, message: 'Team name must be 60 characters or less' });
    }

        if (teamName && teamName !== (m.teamName || '')) {
      const same = await KpiLeaderMapping.findOne({ leader_id: m.leader_id, isActive: true, teamName, _id: { $ne: m._id } });
      if (same) return res.status(409).json({ success: false, message: 'This leader already has another team with this name' });
    }

    const member_ids = [...new Set(req.body.member_ids || [])].filter(id => id !== String(m.leader_id));
    if (!member_ids.length) {
      return res.status(400).json({ success: false, message: 'At least 1 member required' });
    }
    const conflicts = await findConflicts(member_ids, m._id);
    if (conflicts.length) {
      return res.status(409).json({ success: false, message: 'Some members are already under another leader' });
    }

    const wasLeave = m.permissions?.leave_approval !== false;
    const permissions = req.body.permissions
      ? normPerms(req.body.permissions)
      : { kpi_view: m.permissions?.kpi_view !== false, leave_approval: wasLeave };
    if (!permissions.kpi_view && !permissions.leave_approval) {
      return res.status(400).json({ success: false, message: 'Select at least one access (KPI view / Leave approval)' });
    }

    const oldIds = m.member_ids.map(String);
    const removed = oldIds.filter(id => !member_ids.includes(id));
    const added = member_ids.filter(id => !oldIds.includes(id));

    // Levels: old levels are kept; newly added members MUST be marked (old unmarked members may stay unmarked)
    const levelMap = new Map((m.member_levels || []).map(l => [String(l.member_id), l.level]));
    cleanLevels(req.body.member_levels, member_ids).forEach((lv, id) => levelMap.set(id, lv));
    const needMark = added.filter(id => !levelMap.has(String(id)));
    if (needMark.length) {
      return res.status(400).json({ success: false, message: 'Mark every newly added member as Senior or Junior' });
    }

    m.teamName = teamName;
    m.member_ids = member_ids;
    m.member_levels = member_ids
      .filter(id => levelMap.has(String(id)))
      .map(id => ({ member_id: id, level: levelMap.get(String(id)) }));
    m.permissions = permissions;
    await m.save();

    if (wasLeave && !permissions.leave_approval) await forwardPendingToHr(m.leader_id, oldIds);   // only THIS team's members
    else if (removed.length) await forwardPendingToHr(m.leader_id, removed);

    if (added.length) {
      await notifyTeam({ leaderId: m.leader_id, memberIds: added, teamSize: member_ids.length, notifyLeader: false });
    }

    res.json({ success: true, data: m });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// DELETE /api/kpi-leader/:id  (soft remove -> leader access goes immediately)
router.delete('/:id', auth, hrOnly, async (req, res) => {
  try {
    const m = await KpiLeaderMapping.findByIdAndUpdate(req.params.id, { isActive: false });
    if (m) await forwardPendingToHr(m.leader_id, m.member_ids);   // only THIS team's members
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;