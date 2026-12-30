const XLSX = require("xlsx");

const text = (v) => String(v ?? "").trim();

module.exports = function parseSalaryStatement(buffer) {
  const wb = XLSX.read(buffer, { type: "buffer" });
  const sheetName = wb.SheetNames[0];
  const sheet = wb.Sheets[sheetName];
  const data = XLSX.utils.sheet_to_json(sheet, {
    header: 1, raw: true, defval: null, blankrows: true,
  });

  const headerIndex = data.findIndex((r) => /^sl\.?\s*no/i.test(text(r[0])));
  if (headerIndex === -1) throw new Error("'Sl.no' heading row not found");

  const columns = data[headerIndex].map(text);
  const find = (re) => columns.findIndex((c) => re.test(c));
  const nameCol = find(/^name$/i);
  const remarksCol = find(/^remarks$/i);
  if (nameCol === -1 || remarksCol === -1) throw new Error("'Name' / 'REMARKS' column is missing");

  const startRow = XLSX.utils.decode_range(sheet["!ref"]).s.r;
  const merges = (sheet["!merges"] || []).filter((m) => m.s.r - startRow === headerIndex);

  let department = "";
  const rows = data.map((r, order) => {
    const cells = columns.map((_, i) => r[i] ?? null);
    const filled = cells.filter((v) => text(v) !== "");
    const firstCells = cells.slice(0, 3).map(text);
    let type = "other";

    if (/^sl\.?\s*no/i.test(text(cells[0]))) type = "header";
    else if (firstCells.some((v) => /^(grand\s*)?total/i.test(v))) type = "total";
    else if (order > headerIndex && filled.length === 1 && text(cells[0]) && isNaN(cells[0])) {
      type = "department";
      department = text(cells[0]);
    } else if (order > headerIndex && text(cells[nameCol])) type = "employee";

    const isGrand = firstCells.some((v) => /^grand/i.test(v));
    const row = { order, type, cells, department: isGrand ? "" : department };

    if (type === "employee") {
      row.paymentStatus = text(cells[remarksCol]).toUpperCase();
      if (row.paymentStatus === "PAID") row.paidBy = "As per Excel";
    }
    return row;
  });

  return { sheetName, columns, merges, rows };
};