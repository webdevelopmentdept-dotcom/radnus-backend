const Counter = require("../models/Counter");

const IST = 5.5 * 60 * 60 * 1000;
const startOfTodayIST = () => {
  const n = new Date(Date.now() + IST);
  n.setUTCHours(0, 0, 0, 0);
  return new Date(n.getTime() - IST);
};
const startOfMonthIST = () => {
  const n = new Date(Date.now() + IST);
  n.setUTCDate(1);
  n.setUTCHours(0, 0, 0, 0);
  return new Date(n.getTime() - IST);
};

// Body → clean values
const clean = (b = {}) => ({
  customerName: String(b.customerName || "").trim(),
  contactNo: String(b.contactNo || "").replace(/\D/g, ""),
  email: String(b.email || "").trim().toLowerCase(),
  shopName: String(b.shopName || "").trim(),
  address: String(b.address || "").trim(),
  district: String(b.district || "").trim(),
  state: String(b.state || "").trim() || "Tamil Nadu",
  pincode: String(b.pincode || "").replace(/\D/g, ""),
  aadhaarNo: String(b.aadhaarNo || "").replace(/\D/g, ""),
});

const validate = (d, docs) => {
  const e = [];
  if (!d.customerName) e.push("Customer name is required");
  if (!/^\d{10}$/.test(d.contactNo)) e.push("Contact No must be 10 digits");
  if (d.email && !/^\S+@\S+\.\S+$/.test(d.email)) e.push("Enter a valid email");
  if (!d.shopName) e.push("Shop name is required");
  if (!d.address) e.push("Address is required");
  if (!d.district) e.push("District is required");
  if (!/^\d{6}$/.test(d.pincode)) e.push("Pincode must be 6 digits");
  if (!/^\d{12}$/.test(d.aadhaarNo)) e.push("Aadhaar No must be 12 digits");
  if (!docs.photo) e.push("Upload the photo");
  if (!docs.aadhaar) e.push("Upload the Aadhaar document");
  return e;
};

// RAD-DST-2026-0001
async function nextApplicationNo() {
  const year = new Date().getFullYear();
  const c = await Counter.findOneAndUpdate(
    { name: `distributor-${year}` },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return `RAD-DST-${year}-${String(c.seq).padStart(4, "0")}`;
}

const buildFilter = (q = {}) => {
  const filter = {};
  if (q.staffId) filter.staffId = q.staffId;
  if (q.from || q.to) {
    filter.enrollmentDate = {};
    if (q.from) filter.enrollmentDate.$gte = new Date(q.from);
    if (q.to) filter.enrollmentDate.$lte = new Date(new Date(q.to).setHours(23, 59, 59, 999));
  }
  if (q.search) {
    const rx = { $regex: String(q.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    filter.$or = [{ customerName: rx }, { contactNo: rx }, { applicationNo: rx }, { shopName: rx }];
  }
  return filter;
};

const summarize = (list) => {
  const t0 = startOfTodayIST();
  const m0 = startOfMonthIST();
  const map = {};
  list.forEach((s) => {
    const k = String(s.staffId);
    if (!map[k]) map[k] = { staffId: k, name: s.staffName, count: 0 };
    map[k].count += 1;
  });
  return {
    total: list.length,
    today: list.filter((s) => new Date(s.enrollmentDate) >= t0).length,
    thisMonth: list.filter((s) => new Date(s.enrollmentDate) >= m0).length,
    byEmployee: Object.values(map).sort((a, b) => b.count - a.count),
  };
};

async function sendExcel(res, list) {
  const ExcelJS = require("exceljs");
  const D = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" }) : "");
  const wb = new ExcelJS.Workbook();
  wb.creator = "Radnus Connect";
  const ws = wb.addWorksheet("Distributors", { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = [
    { header: "Application No", key: "applicationNo", width: 20 },
    { header: "Date", key: "date", width: 12 },
    { header: "Customer Name", key: "customerName", width: 26 },
    { header: "Contact", key: "contactNo", width: 15 },
    { header: "Email", key: "email", width: 26 },
    { header: "Shop Name", key: "shopName", width: 24 },
    { header: "Address", key: "address", width: 36 },
    { header: "District", key: "district", width: 16 },
    { header: "State", key: "state", width: 14 },
    { header: "Pincode", key: "pincode", width: 10 },
    { header: "Aadhaar No", key: "aadhaarNo", width: 16 },
    { header: "Enrolled By", key: "staffName", width: 20 },
    { header: "Photo", key: "photo", width: 8 },
    { header: "Aadhaar Doc", key: "aadhaarDoc", width: 12 },
  ];
  list.forEach((s) =>
    ws.addRow({
      applicationNo: s.applicationNo,
      date: D(s.enrollmentDate),
      customerName: s.customerName,
      contactNo: s.contactNo,
      email: s.email || "",
      shopName: s.shopName,
      address: s.address,
      district: s.district,
      state: s.state,
      pincode: s.pincode,
      aadhaarNo: s.aadhaarNo,
      staffName: s.staffName,
      photo: s.documents?.photo?.url ? "Yes" : "No",
      aadhaarDoc: s.documents?.aadhaar?.url ? "Yes" : "No",
    })
  );
  ws.getColumn("aadhaarNo").numFmt = "@";
  const h = ws.getRow(1);
  h.font = { bold: true, color: { argb: "FFFFFFFF" } };
  h.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2A3EB1" } };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="distributors-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}

module.exports = { clean, validate, nextApplicationNo, buildFilter, summarize, sendExcel };