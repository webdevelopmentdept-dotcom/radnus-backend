// models/KpiClassificationConfig.js  one document: the KPI score bands (label, minimum %, colour)
const mongoose = require('mongoose');

const LevelSchema = new mongoose.Schema({
  key:   { type: String, required: true },                 // fixed id, never changes (e.g. "excellent")
  label: { type: String, required: true, trim: true, maxlength: 40 },
  min:   { type: Number, required: true, min: 0, max: 100 }, // lowest score (%) that belongs to this band
  color: { type: String, default: '#64748b' },             // text / border colour
  bg:    { type: String, default: '#f1f5f9' },             // background colour
}, { _id: false });

const KpiClassificationConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'main', unique: true },
  levels: { type: [LevelSchema], default: [] },
  updated_by_name: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.KpiClassificationConfig
  || mongoose.model('KpiClassificationConfig', KpiClassificationConfigSchema);