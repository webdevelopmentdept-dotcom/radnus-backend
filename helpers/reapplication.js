// Reapplication helpers — Excel export (admin + report) rendukkum common
const fmt = (d) => (d ? new Date(d).toLocaleDateString("en-IN") : "");

const reappRowData = (c) => {
  const r = c.application?.reapplication || {};
  const hist = Array.isArray(r.history) ? r.history : [];
  const count = r.count || hist.length || 0;
  return {
    reappYes: count > 0 ? "Yes" : "No",
    reappCount: count,
    reappDates: hist.map((h) => fmt(h.at)).filter(Boolean).join(", "),
    reappReason: hist.map((h) => h.reason).filter(Boolean).join(" | "),
  };
};

module.exports = { reappRowData };