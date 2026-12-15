const mongoose = require("mongoose");

// "  neckband   x3 " -> "NECKBAND X3"  (trim + single spaces + UPPERCASE)
const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();

// Product master for the Sales module. Master data only: no stock, no price.
// Brand (OEM / RADNUS / RIVIERA / TRMS / TOOLS ...) + Name is unique, so the same
// name under two different brands is allowed, but never twice under the same brand.
const salesProductSchema = new mongoose.Schema(
  {
    brand: { type: String, required: true, set: norm },
    name: { type: String, required: true, set: norm },
    active: { type: Boolean, default: true },
    source: { type: String, enum: ["SEED", "EMPLOYEE", "ADMIN"], default: "SEED" },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true }
);

salesProductSchema.index({ brand: 1, name: 1 }, { unique: true });

const Model = mongoose.model("SalesProduct", salesProductSchema);
Model.norm = norm;
module.exports = Model;