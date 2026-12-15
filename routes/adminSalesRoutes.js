const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const auth = require("../middleware/auth");
const adminOnly = require("../middleware/adminOnly");
router.use(auth, adminOnly);

const Employee = require("../models/Employee");
const SalesProduct = require("../models/SalesProduct");
const SalesOrder = require("../models/SalesOrder");

// Orders list / summary / Excel for admin: use the existing
//   GET /api/sales/report   and   GET /api/sales/report/export   (admin already has view access there).

// ══════════════════════════════════════════════════════
//  ACCESS TOGGLES (same pattern as admin-admission)
// ══════════════════════════════════════════════════════
router.get("/access/employees", async (req, res) => {
  try {
    const filter = {};
    if (req.query.search) filter.name = { $regex: String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    if (req.query.department) filter.department = req.query.department;
    // Relieved / Fired employees shouldn't appear in the access list
    filter.status = { $nin: ["relieved", "fired"] };
    filter.exitType = { $nin: ["relieved", "fired"] };
    const employees = await Employee.find(filter).select("name email department canManageSales salesReportAccess").sort({ name: 1 });
    res.json({ success: true, data: employees });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

const toggle = (field) => async (req, res) => {
  try {
    const emp = await Employee.findByIdAndUpdate(req.params.id, { [field]: !!req.body.enabled }, { new: true }).select(`name ${field}`);
    if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
    res.json({ success: true, data: emp });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
router.patch("/access/:id", toggle("canManageSales"));
router.patch("/access/:id/report-access", toggle("salesReportAccess"));

// ══════════════════════════════════════════════════════
//  PRODUCT MASTER
//  Renaming / disabling never changes old quotations (orders keep a snapshot).
// ══════════════════════════════════════════════════════
const dupMsg = (brand, name) => `${brand} - ${name} already exists`;

// GET /api/admin-sales/products?search=&brand=&active=
router.get("/products", async (req, res) => {
  try {
    const filter = {};
    if (req.query.brand) filter.brand = SalesProduct.norm(req.query.brand);
    if (req.query.active === "true") filter.active = true;
    if (req.query.active === "false") filter.active = false;
    if (req.query.search) {
      filter.name = { $regex: String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    }
    const data = await SalesProduct.find(filter).sort({ brand: 1, name: 1 });
    const brandRows = await SalesProduct.aggregate([{ $group: { _id: "$brand", count: { $sum: 1 } } }, { $sort: { _id: 1 } }]);
    res.json({ success: true, data, total: data.length, brands: brandRows.map((b) => ({ brand: b._id, count: b.count })) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/admin-sales/products { brand, name }
router.post("/products", async (req, res) => {
  try {
    const brand = SalesProduct.norm(req.body.brand);
    const name = SalesProduct.norm(req.body.name);
    if (!brand || !name) return res.status(400).json({ success: false, message: "Brand and product name are required" });
    const doc = await SalesProduct.create({ brand, name, source: "ADMIN", createdByName: "Admin" });
    res.status(201).json({ success: true, data: doc });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: dupMsg(SalesProduct.norm(req.body.brand), SalesProduct.norm(req.body.name)) });
    res.status(400).json({ success: false, message: err.message });
  }
});

// PUT /api/admin-sales/products/:id { brand?, name?, active? }
router.put("/products/:id", async (req, res) => {
  try {
    const doc = await SalesProduct.findById(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Product not found" });

    if (req.body.brand !== undefined) {
      const b = SalesProduct.norm(req.body.brand);
      if (!b) return res.status(400).json({ success: false, message: "Brand cannot be empty" });
      doc.brand = b;
    }
    if (req.body.name !== undefined) {
      const n = SalesProduct.norm(req.body.name);
      if (!n) return res.status(400).json({ success: false, message: "Product name cannot be empty" });
      doc.name = n;
    }
    if (req.body.active !== undefined) doc.active = !!req.body.active;

    await doc.save();
    res.json({ success: true, data: doc });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: "Another product with the same brand and name already exists" });
    res.status(400).json({ success: false, message: err.message });
  }
});

// DELETE /api/admin-sales/products/:id — blocked when any order uses it (disable it instead)
router.delete("/products/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: "Product not found" });
    const used = await SalesOrder.countDocuments({ "items.productId": req.params.id });
    if (used > 0) {
      return res.status(400).json({ success: false, message: `This product is used in ${used} order(s). Disable it instead of deleting` });
    }
    const doc = await SalesProduct.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Product not found" });
    res.json({ success: true, message: "Product deleted" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT /api/admin-sales/brands/rename { from, to }
// Clean-up for brands typed wrongly by employees (e.g. "OEMM" -> "OEM"). Also merges two brands.
// If the target brand already has the same product name, nothing is changed and the clashes are listed.
router.put("/brands/rename", async (req, res) => {
  try {
    const from = SalesProduct.norm(req.body.from);
    const to = SalesProduct.norm(req.body.to);
    if (!from || !to) return res.status(400).json({ success: false, message: "Both brand names are required" });
    if (from === to) return res.status(400).json({ success: false, message: "Both brand names are the same" });

    const [src, dst] = await Promise.all([
      SalesProduct.find({ brand: from }).select("name"),
      SalesProduct.find({ brand: to }).select("name"),
    ]);
    if (!src.length) return res.status(404).json({ success: false, message: `No products under ${from}` });

    const dstNames = new Set(dst.map((p) => p.name));
    const clashes = src.filter((p) => dstNames.has(p.name)).map((p) => p.name);
    if (clashes.length) {
      return res.status(409).json({
        success: false,
        message: `${clashes.length} product(s) already exist under ${to}. Rename or delete them first`,
        clashes,
      });
    }
    const r = await SalesProduct.updateMany({ brand: from }, { $set: { brand: to } });
    res.json({ success: true, message: `${r.modifiedCount} product(s) moved from ${from} to ${to}` });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: "Duplicate product found while renaming" });
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;