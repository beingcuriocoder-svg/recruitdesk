// Server-authoritative INR prepaid credit packs (retained for future billing re-integration).
const CREDIT_PACKS = Object.freeze({
  pack_99: Object.freeze({
    id: "pack_99",
    label: "Starter Pack (₹99)",
    price_paise: 9900,
    credits_paise: 9900,
    currency: "INR",
    description: "99 PDF/DOC exports or 198 HTML/TXT exports",
  }),
  pack_249: Object.freeze({
    id: "pack_249",
    label: "Growth Pack (₹249)",
    price_paise: 24900,
    credits_paise: 24900,
    currency: "INR",
    description: "249 PDF/DOC exports or 498 HTML/TXT exports",
  }),
  pack_499: Object.freeze({
    id: "pack_499",
    label: "Agency Pack (₹499)",
    price_paise: 49900,
    credits_paise: 52500, // ~5% bonus credits
    currency: "INR",
    description: "Includes ₹26 bonus credits for agency teams",
  }),
});

const EXPORT_COSTS_PAISE = Object.freeze({
  txt: 50,
  html: 50,
  docx: 100,
  pdf: 100,
});

function getPackById(packId) {
  return CREDIT_PACKS[packId] || null;
}

function listPacks() {
  return Object.values(CREDIT_PACKS);
}

function getExportCostPaise(format) {
  return EXPORT_COSTS_PAISE[format] || null;
}

module.exports = {
  CREDIT_PACKS,
  EXPORT_COSTS_PAISE,
  getPackById,
  listPacks,
  getExportCostPaise,
};
