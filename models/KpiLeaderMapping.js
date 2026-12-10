const mongoose = require('mongoose');

const kpiLeaderMappingSchema = new mongoose.Schema({
  leader_id:  { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  member_ids: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],
    teamName:   { type: String, trim: true, maxlength: 60, default: '' },
  isActive:   { type: Boolean, default: true },
  // What this team leader can do for the team. Missing field on old docs = both allowed.
  permissions: {
    kpi_view:       { type: Boolean, default: true },
    leave_approval: { type: Boolean, default: true },
  },

   // Team Lead incentive: Senior / Junior level of each member (HR marks it on the Team Leaders page).
  // A member with no entry here is "unmarked" and does NOT earn the leader any incentive.
  member_levels: [{
    _id: false,
    member_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    level:     { type: String, enum: ['senior', 'junior'], required: true },
  }],

  // Life Growth: when true, members of this team may share a goal with this leader.
  // Default FALSE (private by default). Kept outside `permissions` on purpose, so the
  // existing HR team-edit code (which rewrites `permissions`) can never overwrite it.
  growth_review_enabled: { type: Boolean, default: false },
  created_by: { type: String, default: 'hr' },
}, { timestamps: true });

// One leader can lead several teams, but not two active teams with the same name
kpiLeaderMappingSchema.index(
  { leader_id: 1, teamName: 1 },
  { unique: true, partialFilterExpression: { isActive: true } }
);

module.exports = mongoose.model('KpiLeaderMapping', kpiLeaderMappingSchema);