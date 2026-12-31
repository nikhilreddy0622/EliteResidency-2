const ExcelJS = require('exceljs');
const { dayKey } = require('./invoiceDates');

const thinBorder = { style: 'thin', color: { argb: 'FF000000' } };
const monthLabel = (date) => new Intl.DateTimeFormat('en-IN', { month: 'long', year: '2-digit', timeZone: 'UTC' }).format(date).toUpperCase().replace(' ', '- ');
const fmtDate = (value) => dayKey(value).split('-').reverse().join('.');

const taxRate = (report) => Number(((Number(report.cgstRate || 0) + Number(report.sgstRate || 0) + Number(report.igstRate || 0)) / 100).toFixed(4));

const unique = (values) => [...new Set(values.map((value) => String(value ?? '').trim()).filter(Boolean))];

// The GST sales register has exactly one row per invoice (document). An invoice
// with several line items is combined into a single row; writing one row per
// item repeated the same Document Number on consecutive rows.
function buildInvoiceRow(report) {
  const items = report.lineItems || [];
  const rate = taxRate(report);
  const b2b = Boolean(report.partyDetails?.gstin);
  const single = items.length === 1 ? items[0] : null;
  const taxable = Number(items.reduce((sum, item) => sum + Number(item.amount || 0), 0).toFixed(2));
  // Reverse charge: the rate is listed but no tax is charged. Invoices locked
  // before that rule still carry tax and are exported as they were issued.
  const storedTax = Number(report.cgstAmount || 0) + Number(report.sgstAmount || 0) + Number(report.igstAmount || 0);
  const untaxed = report.invoiceType === 'gst_returnable' && !(report.isLocked && storedTax > 0);
  const taxOf = (percent) => (untaxed ? 0 : Number((taxable * Number(percent || 0) / 100).toFixed(2)));
  const cgst = taxOf(report.cgstRate);
  const sgst = taxOf(report.sgstRate);
  const igst = taxOf(report.igstRate);
  const description = unique(items.map((item) => item.description)).join(', ');
  const hsn = single
    ? (single.exportHsnCode !== undefined ? single.exportHsnCode : (single.hsnCode || ''))
    : unique(items.map((item) => item.hsnCode)).join(', ');
  const units = unique(items.map((item) => item.uom || 'OTH'));
  const quantity = single
    ? (single.exportQuantity !== undefined ? single.exportQuantity : (single.quantity ?? ''))
    : (units.length === 1 ? Number(items.reduce((sum, item) => sum + Number(item.quantity || 0), 0).toFixed(3)) : '');
  // Use calculated values instead of formula-only cells. Excel-compatible
  // viewers do not consistently recalculate a downloaded workbook, which
  // otherwise leaves CGST, SGST and document total visibly blank.
  return [b2b ? 'B2B' : 'B2C', fmtDate(report.invoiceDate), report.invoiceNumber, report.partyDetails?.name || '', report.partyDetails?.gstin || '', (report.partyDetails?.state || 'TELANGANA').toUpperCase(), 'S', description, hsn, quantity, units.length === 1 ? units[0] : 'OTH', taxable, rate, cgst, sgst, report.igstRate ? igst : '', Number((taxable + cgst + sgst + igst).toFixed(2)), report.notes?.includes('Cancelled') ? 'Cancelled' : ''];
}

async function buildGstSalesWorkbook(reports, { month }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'BHARATH ELITE ENTERPRISES';
  workbook.calcProperties.fullCalcOnLoad = true;
  const sheet = workbook.addWorksheet('Sales Invoice', { views: [{ showGridLines: false }] });
  sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  const widths = [13.285, 16.57, 17.285, 36.57, 25.57, 20.14, 13, 75.71, 14.14, 12.71, 11.14, 17.14, 10.14, 16.285, 16.71, 17, 23.71, 12.71, 12.71];
  widths.forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  sheet.mergeCells('A2:C2');
  sheet.mergeCells('E2:Q2');
  const selectedDate = month ? new Date(`${month}-01T00:00:00Z`) : reports[0]?.invoiceDate || new Date();
  sheet.getCell('A2').value = `${monthLabel(selectedDate)} SALES   `;
  sheet.getCell('D2').value = reports[0]?.companyDetails?.gstin || '36AJVPP5821A1Z2';
  sheet.getRow(2).height = 45.75;
  sheet.getRow(3).height = 83.25;
  const titleStyle = { font: { name: 'Times New Roman', size: 20, bold: true }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } }, alignment: { horizontal: 'center', vertical: 'middle', wrapText: true }, border: { top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder } };
  sheet.getCell('A2').style = titleStyle;
  sheet.getCell('D2').style = titleStyle;
  const headers = ['Document Type Code', 'Document Date*', 'Document Number*', 'Recipient Billing Name', 'Recipient Billing GSTIN', 'Place of Supply ', 'Is the item a GOOD (G) or SERVICE (S)', 'Item Description', 'HSN or SAC code', 'Quantity', 'Item Unit of Measurement', 'Item Taxable Value*', 'TAX RATE', 'CGST Amount', 'SGST Amount', 'IGST Amount', 'Total Document Value', 'HWPM ASH DETE'];
  const headerFills = ['FFFEF2CB', 'FFD9E2F3', 'FFD9E2F3', 'FFD9EAD3', 'FFD9EAD3', 'FFD9EAD3', 'FFD9E2F3', 'FFD9E2F3', 'FFD9E2F3', 'FFD9E2F3', 'FFD9E2F3', 'FFFCE4D6', 'FFFCE4D6', 'FFFCE4D6', 'FFFCE4D6', 'FFFCE4D6', 'FFFCE4D6', 'FFD9E2F3'];
  headers.forEach((header, index) => {
    const cell = sheet.getCell(3, index + 1);
    cell.value = [2, 3, 12].includes(index + 1)
      ? { richText: [{ text: header.slice(0, -1) }, { text: '*', font: { name: 'Times New Roman', size: 14, bold: true, color: { argb: 'FFFF0000' } } }] }
      : header;
    cell.font = { name: 'Times New Roman', size: 14, bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: headerFills[index] } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = { left: thinBorder, right: thinBorder, top: thinBorder, bottom: thinBorder };
  });
  const rows = reports.map((report) => ({ report, values: buildInvoiceRow(report) }));
  let rowIndex = 4;
  rows.forEach(({ report, values }) => {
    const row = sheet.getRow(rowIndex);
    values.forEach((value, column) => { const cell = row.getCell(column + 1); cell.value = value; cell.font = { name: 'Times New Roman', size: 14 }; cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; cell.border = { left: thinBorder, right: thinBorder, top: thinBorder, bottom: thinBorder }; });
    row.getCell(12).numFmt = '0.00'; row.getCell(13).numFmt = '0%'; [14, 15, 16, 17].forEach((column) => { row.getCell(column).numFmt = '0.00'; });
    if (report.notes?.includes('Cancelled')) {
      [9, 10, 11, 12, 13, 14, 15, 16, 17, 18].forEach((column) => { row.getCell(column).font = { name: 'Times New Roman', size: 14, color: { argb: 'FFFF0000' } }; });
    }
    row.height = 25.5;
    rowIndex += 1;
  });
  const total = sheet.getRow(rowIndex);
  total.getCell(11).value = 'TOTAL';
  // Totals are the sum of the rows written above, so they always match the sheet.
  [12, 13, 14, 15, 16, 17].forEach((column) => {
    const result = rows.reduce((sum, { values }) => sum + (Number(values[column - 1]) || 0), 0);
    total.getCell(column).value = column === 13 ? result : Number(result.toFixed(2));
    total.getCell(column).numFmt = column === 13 ? '0%' : '0.00';
  });
  for (let column = 1; column <= 18; column += 1) { const cell = total.getCell(column); cell.font = { name: 'Times New Roman', size: 14, bold: true }; cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; cell.border = { left: thinBorder, right: thinBorder, top: thinBorder, bottom: thinBorder }; }
  const validation = workbook.addWorksheet('Data Validation');
  validation.addRow(['Item_Category', 'Credit Debit', 'Tax Rate']);
  [['G', 'C', 0], ['S', 'D', 0.1], ['NA', '', 0.25], ['', '', 3], ['', '', 5], ['', '', 12], ['', '', 18], ['', '', 28]].forEach((row) => validation.addRow(row));
  return workbook;
}

module.exports = { buildGstSalesWorkbook };
