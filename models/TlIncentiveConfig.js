// models/TlIncentiveConfig.js
// Single settings document for the Team Lead incentive (HR editable, nothing hard-coded).
const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  key:            { type: String, default: 'default', unique: true },
  threshold:      { type: Number, default: 50 },    // member KPI avg % needed
  senior_amount:  { type: Number, default: 1000 },  // Rs per eligible Senior member
  junior_amount:  { type: Number, default: 500 },   // Rs per eligible Junior member
  updated_by_name:{ type: String, default: '' },
}, { timestamps: true });

schema.statics.get = async function () {
  let c = await this.findOne({ key: 'default' });
  if (!c) c = await this.create({ key: 'default' });
  return c;
};

module.exports = mongoose.model('TlIncentiveConfig', schema);