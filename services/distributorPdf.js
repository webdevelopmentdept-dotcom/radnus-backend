// Distributor Enrollment Form PDF (A4)
const PDFDocument = require("pdfkit");
const fs = require("fs");
const path = require("path");

const NAVY = "#12296b";
const RED = "#c8102e";
const INK = "#111111";
const GREY = "#555555";
const LINE = "#9a9a9a";
const PAGE_W = 595.28;
const M = 36;
const CW = PAGE_W - M * 2;

const LOGO = path.join(__dirname, "assets", "radnus-logo.png");
const COMPANY = {
  name: "Radnus Communication",
  addr: "242/244, Sinnaya Plaza, MG Road, Puducherry-605001",
  phone: "+91 9940973030; +91 9894436987",
};
const DECLARATION =
  "I hereby declare that the information furnished above is true and correct to the best of my knowledge. " +
  "I agree to abide by the rules and terms & conditions of RADNUS Communication for the distributorship, " +
  "and I consent to the use of my information for official purposes.";

const fmtDate = (d) => {
  if (!d) return "";
  const x = new Date(d);
  if (isNaN(x)) return "";
  return `${String(x.getDate()).padStart(2, "0")}/${String(x.getMonth() + 1).padStart(2, "0")}/${x.getFullYear()}`;
};
const maskAadhaar = (a) => {
  const d = String(a || "").replace(/\D/g, "");
  return d.length < 4 ? d : `XXXX XXXX ${d.slice(-4)}`;
};

// Cloudinary: force JPG so pdfkit can embed it (also turns a PDF's 1st page into an image)
const toJpg = (url) =>
  url && url.includes("res.cloudinary.com") && url.includes("/upload/") ? url.replace("/upload/", "/upload/f_jpg/") : url;

async function fetchImage(url) {
  if (!url) return null;
  try {
    const r = await fetch(toJpg(url));
    if (!r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  } catch {
    return null;
  }
}

function field(doc, label, value, x, y, w) {
  doc.font("Times-Bold").fontSize(9).fillColor(GREY).text(String(label).toUpperCase(), x, y, { width: w, characterSpacing: 0.4 });
  const v = String(value || "-");
  doc.font("Times-Roman").fontSize(12).fillColor(INK);
  const h = doc.heightOfString(v, { width: w });
  doc.text(v, x, y + 13, { width: w });
  const bottom = y + 13 + h + 3;
  doc.moveTo(x, bottom).lineTo(x + w, bottom).dash(1, { space: 2 }).lineWidth(0.6).strokeColor(LINE).stroke().undash();
  return bottom - y + 10;
}

function heading(doc, t, y) {
  doc.font("Times-Bold").fontSize(11.5).fillColor(NAVY).text(t, M, y, { width: CW });
  doc.moveTo(M, y + 16).lineTo(M + CW, y + 16).lineWidth(1).strokeColor(NAVY).stroke();
  return y + 24;
}

function build(doc, d, photo, aadhaar) {
  // header
  doc.rect(0, 0, PAGE_W, 6).fill(RED);
  if (fs.existsSync(LOGO)) {
    try { doc.image(LOGO, M, 20, { height: 44 }); } catch { /* ignore */ }
  }
  doc.font("Times-Bold").fontSize(16).fillColor(NAVY).text(COMPANY.name, M, 22, { width: CW, align: "right" });
  doc.font("Times-Roman").fontSize(9).fillColor(GREY).text(COMPANY.addr, M, 42, { width: CW, align: "right" });
  doc.text(`Phone: ${COMPANY.phone}`, M, 54, { width: CW, align: "right" });

  doc.rect(M, 78, CW, 26).fill(NAVY);
  doc.font("Times-Bold").fontSize(13).fillColor("#ffffff")
    .text("DISTRIBUTOR ENROLLMENT FORM", M, 85, { width: CW, align: "center", characterSpacing: 1 });

  doc.font("Times-Bold").fontSize(10.5).fillColor(INK).text(`Application No: ${d.applicationNo || "-"}`, M, 114, { width: CW / 2 });
  doc.text(`Date: ${fmtDate(d.enrollmentDate)}`, M + CW / 2, 114, { width: CW / 2, align: "right" });

  let y = heading(doc, "I. Applicant Details", 128);

  // photo box (top right)
  const PW = 100, PH = 120, PX = PAGE_W - M - PW, PY = y;
  doc.rect(PX, PY, PW, PH).lineWidth(0.8).strokeColor(LINE).stroke();
  if (photo) {
    try { doc.image(photo, PX + 2, PY + 2, { fit: [PW - 4, PH - 4], align: "center", valign: "center" }); } catch { /* ignore */ }
  } else {
    doc.font("Times-Italic").fontSize(9).fillColor(GREY).text("Photo", PX, PY + PH / 2 - 5, { width: PW, align: "center" });
  }

  const LW = CW - PW - 16;
  const half = (LW - 14) / 2;
  y += field(doc, "Customer Name", d.customerName, M, y, LW);
  const h1 = field(doc, "Contact No", d.contactNo, M, y, half);
  const h2 = field(doc, "Email", d.email, M + half + 14, y, half);
  y += Math.max(h1, h2);
  y += field(doc, "Shop Name", d.shopName, M, y, LW);
  y = Math.max(y, PY + PH + 14);

  y += field(doc, "Address", d.address, M, y, CW);
  const third = (CW - 28) / 3;
  const a = field(doc, "District", d.district, M, y, third);
  const b = field(doc, "State", d.state, M + third + 14, y, third);
  const c = field(doc, "Pincode", d.pincode, M + (third + 14) * 2, y, third);
  y += Math.max(a, b, c);
  y += field(doc, "Aadhaar No", maskAadhaar(d.aadhaarNo), M, y, CW / 2);

  y = heading(doc, "II. Documents", y + 6);
  doc.font("Times-Bold").fontSize(9).fillColor(GREY).text("AADHAAR CARD", M, y);
  y += 14;
  const AW = 260, AH = 160;
  doc.rect(M, y, AW, AH).lineWidth(0.8).strokeColor(LINE).stroke();
  if (aadhaar) {
    try { doc.image(aadhaar, M + 2, y + 2, { fit: [AW - 4, AH - 4], align: "center", valign: "center" }); } catch { /* ignore */ }
  } else {
    doc.font("Times-Italic").fontSize(9).fillColor(GREY).text("Uploaded - view in system", M, y + AH / 2 - 5, { width: AW, align: "center" });
  }
  doc.font("Times-Roman").fontSize(11).fillColor(INK);
  doc.text(`[${d.documents?.photo?.url ? "X" : " "}]  Passport size photograph`, M + AW + 24, y + 10, { width: CW - AW - 24 });
  doc.text(`[${d.documents?.aadhaar?.url ? "X" : " "}]  Aadhaar card copy`, M + AW + 24, y + 30, { width: CW - AW - 24 });
  y += AH + 16;

  y = heading(doc, "III. Declaration", y);
  doc.font("Times-Roman").fontSize(10.5).fillColor(INK).text(DECLARATION, M, y, { width: CW, align: "justify" });

  // signatures
  const sy = 735;
  doc.moveTo(M, sy).lineTo(M + 190, sy).dash(1, { space: 2 }).lineWidth(0.7).strokeColor(INK).stroke().undash();
  doc.moveTo(PAGE_W - M - 190, sy).lineTo(PAGE_W - M, sy).dash(1, { space: 2 }).lineWidth(0.7).strokeColor(INK).stroke().undash();
  doc.font("Times-Bold").fontSize(10).fillColor(INK).text("Signature of Applicant", M, sy + 5, { width: 190 });
  doc.text("Authorised Signatory", PAGE_W - M - 190, sy + 5, { width: 190, align: "right" });

  doc.font("Times-Italic").fontSize(8.5).fillColor(GREY)
    .text(`Enrolled by: ${d.staffName || "-"}   |   ${COMPANY.name}`, M, 780, { width: CW, align: "center" });
}

async function generateDistributorPdf(d) {
  const [photo, aadhaar] = await Promise.all([
    fetchImage(d.documents?.photo?.url),
    fetchImage(d.documents?.aadhaar?.url),
  ]);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: M });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      build(doc, d, photo, aadhaar);
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

module.exports = { generateDistributorPdf };