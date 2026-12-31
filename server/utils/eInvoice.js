const { dayKey, today } = require('./invoiceDates');

// Builds the government (NIC / IRP) e-invoice JSON, schema version 1.1. The
// portal rejects the whole file when any one field breaks its length or format
// limits, so values are fitted to those limits and the rest is reported to the
// user before a file is produced.
const LIMITS = { name: 100, address: 100, location: 50, description: 300 };

const round = (value, places = 2) => Number((Math.round((Number(value) || 0) * 10 ** places + Number.EPSILON) / 10 ** places).toFixed(places));
const digits = (value) => String(value || '').replace(/\D/g, '');
// Quotes, backslashes and line breaks are not accepted in any text field.
const clean = (value) => String(value || '').replace(/["\\]/g, '').replace(/\s+/g, ' ').trim();
const fit = (value, max) => {
  const text = clean(value);
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  return (cut.lastIndexOf(' ') > max / 2 ? cut.slice(0, cut.lastIndexOf(' ')) : text.slice(0, max)).replace(/[\s,;-]+$/, '');
};

const formatDate = (value) => dayKey(value).split('-').reverse().join('/');

// Address exactly as used in the client's accepted e-invoices. The printed
// company address also carries phone and vendor details and is far too long.
const SELLER_ADDRESSES = {
  '36AJVPP5821A1Z2': { Addr1: '2-295', Addr2: 'OPP EAST GATE', Loc: 'SARAPAKA', Pin: 507128 }
};

const STATES = 'andhra pradesh|arunachal pradesh|assam|bihar|chhattisgarh|goa|gujarat|haryana|himachal pradesh|jharkhand|karnataka|kerala|madhya pradesh|maharashtra|manipur|meghalaya|mizoram|nagaland|odisha|punjab|rajasthan|sikkim|tamil nadu|telangana|tripura|uttar pradesh|uttarakhand|west bengal|delhi';
const statePart = new RegExp(`^(${STATES})( state)?$`, 'i');

const pin = (details) => {
  for (const source of [details.pinCode, details.address, details.city]) {
    const match = String(source || '').match(/(?:^|\D)([1-9]\d{5})(?!\d)/);
    if (match) return Number(match[1]);
  }
  return null;
};

// Street lines only: state, PIN, phone and vendor text have their own fields.
const buildAddress = (details) => {
  const parts = String(details.address || '')
    .replace(/(Ph(one)?\.?\s*(No)?\.?\s*:|VENDOR CODE)[\s\S]*$/i, '')
    .split(/\r?\n|,/)
    .map((part) => clean(part).replace(/\b(pin\s*code|pin)\b\s*[:-]*\s*/i, '').replace(/[\s-]*\b[1-9]\d{5}\b\.?/, '').trim())
    .filter((part) => part && !statePart.test(part));
  const places = parts.slice(1).filter((part) => part.length >= 3 && !/\b(dist|district|dt)\b/i.test(part));
  const Loc = fit(places[places.length - 1] || parts[parts.length - 1] || details.city || details.state, LIMITS.location);
  const Addr1 = fit(parts[0], LIMITS.address);
  const rest = fit(parts.slice(1).join(', '), LIMITS.address);
  return { Addr1, Addr2: rest.length >= 3 ? rest : null, Loc, Pin: pin(details) };
};

// The portal takes one number of 6-12 digits. Company records can hold several.
const phone = (value) => {
  const numbers = String(value || '').split(/[;,/]/).map(digits).filter((number) => number.length >= 6 && number.length <= 12);
  return numbers.find((number) => /^[6-9]\d{9}$/.test(number)) || numbers[0] || null;
};

const email = (value) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(value)) ? clean(value) : null);

const stateCode = (details) => {
  const code = digits(details.stateCode) || String(details.gstin || '').slice(0, 2);
  return code ? code.padStart(2, '0').slice(-2) : '';
};

// Portal unit codes. Counted goods are filed as OTH, as in the accepted files.
const UNIT_CODES = new Set('BAG BAL BDL BKL BOU BOX BTL BUN CAN CBM CCM CMS CTN DOZ DRM GGK GMS GRS GYD KGS KLR KME LTR MLT MTR MTS OTH PAC PCS PRS QTL ROL SET SQF SQM SQY TBS TGM THD TON TUB UGS UNT YDS'.split(' '));
const UNIT_ALIASES = { TONS: 'TON', TONNE: 'TON', TONNES: 'TON', MT: 'MTS', KG: 'KGS', LTRS: 'LTR', MTRS: 'MTR', BAGS: 'BAG', SFT: 'SQF' };
const unit = (value) => {
  const code = clean(value).toUpperCase().replace(/[^A-Z]/g, '');
  const mapped = UNIT_ALIASES[code] || code;
  return UNIT_CODES.has(mapped) ? mapped : 'OTH';
};

const GST_RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]{3}$/;

const party = (details, address) => ({
  gstin: clean(details.gstin).toUpperCase(), name: fit(details.name, LIMITS.name), address, code: stateCode(details)
});

function buildEInvoice(report) {
  const sellerSource = report.companyDetails || {};
  const buyerSource = report.partyDetails || {};
  const seller = party(sellerSource, SELLER_ADDRESSES[clean(sellerSource.gstin).toUpperCase()] || buildAddress({ ...sellerSource, address: sellerSource.address || sellerSource.city }));
  const buyer = party(buyerSource, buildAddress(buyerSource));
  const cgstRate = Number(report.cgstRate || 0);
  const sgstRate = Number(report.sgstRate || 0);
  const igstRate = Number(report.igstRate || 0);
  const gstRate = round(cgstRate + sgstRate + igstRate, 3);

  // Under reverse charge the printed invoice carries no tax, but the portal
  // still needs the rate and the tax the buyer owes (with RegRev = Y).
  const items = (report.lineItems || []).map((item, index) => {
    const amount = round(item.amount);
    // 6-digit HSN, as in the accepted files. Codes starting 99 are services.
    const hsn = digits(item.hsnCode || report.hsnCode).slice(0, 6);
    const igst = round(amount * igstRate / 100);
    const cgst = round(amount * cgstRate / 100);
    const sgst = round(amount * sgstRate / 100);
    return {
      SlNo: String(index + 1), PrdDesc: fit(item.description, LIMITS.description), IsServc: hsn.startsWith('99') ? 'Y' : 'N', HsnCd: hsn,
      Qty: round(item.quantity, 3), Unit: unit(item.uom), UnitPrice: round(item.rate, 3), TotAmt: amount,
      Discount: 0, PreTaxVal: 0, AssAmt: amount, GstRt: gstRate, IgstAmt: igst, CgstAmt: cgst, SgstAmt: sgst,
      CesRt: 0, CesAmt: 0, CesNonAdvlAmt: 0, StateCesRt: 0, StateCesAmt: 0, StateCesNonAdvlAmt: 0,
      OthChrg: 0, TotItemVal: round(amount + cgst + sgst + igst)
    };
  });
  // The portal checks the document totals against the sum of the items.
  const sum = (key) => round(items.reduce((total, item) => total + item[key], 0));

  const invoice = {
    Version: '1.1',
    TranDtls: { TaxSch: 'GST', SupTyp: 'B2B', IgstOnIntra: 'N', RegRev: report.invoiceType === 'gst_returnable' ? 'Y' : 'N', EcmGstin: null },
    DocDtls: { Typ: 'INV', No: report.invoiceNumber, Dt: formatDate(report.invoiceDate) },
    SellerDtls: {
      Gstin: seller.gstin, LglNm: seller.name, TrdNm: seller.name, ...seller.address,
      Stcd: seller.code, Ph: phone(sellerSource.phone), Em: email(sellerSource.email)
    },
    BuyerDtls: {
      Gstin: buyer.gstin, LglNm: buyer.name, TrdNm: null, Pos: buyer.code, ...buyer.address,
      Stcd: buyer.code, Ph: phone(buyerSource.phone), Em: null
    },
    ValDtls: {
      AssVal: sum('AssAmt'), IgstVal: sum('IgstAmt'), CgstVal: sum('CgstAmt'), SgstVal: sum('SgstAmt'),
      CesVal: 0, StCesVal: 0, Discount: 0, OthChrg: 0, RndOffAmt: 0, TotInvVal: sum('TotItemVal')
    },
    EwbDtls: null,
    ItemList: items
  };
  return invoice;
}

// Problems the portal would reject and only the user can correct.
function findEInvoiceProblems(report) {
  const invoice = buildEInvoice(report);
  const { SellerDtls: seller, BuyerDtls: buyer, DocDtls: doc, ItemList: items } = invoice;
  const problems = [];
  if (!buyer.Gstin) problems.push('The customer has no GSTIN; e-invoices are only for GST-registered customers');
  else if (!GSTIN.test(buyer.Gstin)) problems.push(`Customer GSTIN ${buyer.Gstin} is not a valid 15-character GSTIN`);
  else if (buyer.Stcd !== buyer.Gstin.slice(0, 2)) problems.push(`Customer state code ${buyer.Stcd} does not match the GSTIN (${buyer.Gstin.slice(0, 2)})`);
  if (!GSTIN.test(seller.Gstin)) problems.push('Company GSTIN is missing or invalid');
  for (const [label, details] of [['Customer', buyer], ['Company', seller]]) {
    if (details.LglNm.length < 3) problems.push(`${label} name must be at least 3 characters`);
    if (!details.Addr1) problems.push(`${label} address is missing`);
    if (details.Loc.length < 3) problems.push(`${label} address needs a town or city`);
    if (!details.Pin) problems.push(`${label} PIN code is missing`);
  }
  if (!/^[A-Z1-9][A-Z0-9/-]{0,15}$/i.test(doc.No)) problems.push(`Invoice number ${doc.No} is not in the portal's format`);
  if (dayKey(report.invoiceDate) > today()) problems.push('Invoice date is in the future');
  if (!items.length) problems.push('The invoice has no items');
  items.forEach((item) => {
    if (item.PrdDesc.length < 3) problems.push(`Item ${item.SlNo}: description must be at least 3 characters`);
    if (!/^(\d{4}|\d{6})$/.test(item.HsnCd) || !Number(item.HsnCd)) problems.push(`Item ${item.SlNo}: HSN/SAC code must have 4, 6 or 8 digits`);
  });
  const cgst = Number(report.cgstRate || 0);
  const sgst = Number(report.sgstRate || 0);
  const igst = Number(report.igstRate || 0);
  if (cgst !== sgst) problems.push('CGST and SGST rates must be equal');
  if (!GST_RATES.includes(round(cgst + sgst + igst, 3))) problems.push(`${round(cgst + sgst + igst, 3)}% is not a GST rate accepted by the portal`);
  if (buyer.Stcd && seller.Stcd) {
    if (buyer.Stcd !== seller.Stcd && cgst + sgst > 0) problems.push('The customer is in another state: use IGST instead of CGST and SGST');
    if (buyer.Stcd === seller.Stcd && igst > 0) problems.push('The customer is in the same state: use CGST and SGST instead of IGST');
  }
  return problems;
}

module.exports = { buildEInvoice, findEInvoiceProblems };
