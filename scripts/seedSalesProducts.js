// scripts/seedSalesProducts.js
// Loads the default Sales products (brand + name) into the SalesProduct master.
// Safe to run more than once: products that already exist (same brand + name) are skipped.
// Run from the backend folder:   node scripts/seedSalesProducts.js
require("dotenv").config();
const mongoose = require("mongoose");
const SalesProduct = require("../models/SalesProduct");
const DATA = require("./salesProductsData");

(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);

    const docs = [];
    Object.entries(DATA).forEach(([brand, names]) => {
      names.forEach((name) => docs.push({ brand, name, source: "SEED" }));
    });

    let added = 0;
    let skipped = 0;
    try {
      // ordered:false -> a duplicate never stops the rest
      const res = await SalesProduct.insertMany(docs, { ordered: false });
      added = res.length;
    } catch (e) {
      if (e.code === 11000 || e.writeErrors) {
        added = e.result?.insertedCount ?? e.insertedDocs?.length ?? 0;
        skipped = docs.length - added;
      } else throw e;
    }

    const total = await SalesProduct.countDocuments();
    console.log(`Sales products: ${added} added, ${skipped} already existed. Total in master: ${total}`);
  } catch (err) {
    console.error("Seed failed:", err.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();