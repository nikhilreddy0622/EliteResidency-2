// Invoice dates are calendar days in India. They are stored as UTC midnight;
// older invoices hold an exact timestamp. Reading either one in IST gives the
// day that was printed on the invoice.
const istDay = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata' });

const dayKey = (value) => istDay.format(new Date(value)); // 'YYYY-MM-DD'
const today = () => dayKey(new Date());
const toStoredDate = (day) => new Date(`${day}T00:00:00.000Z`);
const displayDay = (day) => day.split('-').reverse().join('-');

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const parseDay = (value) => {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) throw badRequest('Invoice date is invalid');
  const day = text.length === 10 ? text : dayKey(text);
  const parsed = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) throw badRequest('Invoice date is invalid');
  return day;
};

// Financial year (Apr-Mar) of a 'YYYY-MM-DD' day, e.g. '2026-27'.
const financialYearOf = (day) => {
  const [year, month] = day.split('-').map(Number);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String(start + 1).slice(-2)}`;
};

// Invoice numbers and dates must rise together: an invoice can be dated no
// earlier than the invoice numbered before it and no later than the one after.
// Pass the sequence number of an existing invoice, or none for a new invoice.
async function getDateWindow(Report, { sequenceNumber = null, financialYear = null } = {}, session = null) {
  const fields = 'invoiceNumber invoiceDate sequenceNumber';
  const [previous, next] = await Promise.all([
    Report.findOne(sequenceNumber === null ? {} : { sequenceNumber: { $lt: sequenceNumber } }).sort({ sequenceNumber: -1 }).select(fields).session(session).lean(),
    sequenceNumber === null ? null : Report.findOne({ sequenceNumber: { $gt: sequenceNumber } }).sort({ sequenceNumber: 1 }).select(fields).session(session).lean()
  ]);
  const describe = (report) => (report ? { invoiceNumber: report.invoiceNumber, date: dayKey(report.invoiceDate) } : null);
  const before = describe(previous);
  const after = describe(next);

  let min = before?.date || null;
  // Future dates are not allowed, unless the previous invoice already has one.
  let max = [today(), min].filter(Boolean).sort().pop();
  if (after && after.date < max) max = after.date;
  // The number carries the financial year, so an existing invoice stays in it.
  if (financialYear) {
    const start = Number(financialYear.slice(0, 4));
    if (!min || min < `${start}-04-01`) min = `${start}-04-01`;
    if (max > `${start + 1}-03-31`) max = `${start + 1}-03-31`;
  }
  return { min, max, previous: before, next: after };
}

function assertDateInWindow(day, { min, max, previous, next }) {
  if (min && max < min) {
    throw badRequest(`This date cannot be changed: invoice ${previous?.invoiceNumber} is dated ${displayDay(min)} but the following invoice ${next?.invoiceNumber || ''} is dated ${displayDay(max)}. Correct those dates first.`);
  }
  if (min && day < min) {
    throw badRequest(previous?.date === min
      ? `Invoice date cannot be before ${displayDay(min)}, the date of the previous invoice ${previous.invoiceNumber}`
      : `Invoice date cannot be before ${displayDay(min)}, the start of this invoice's financial year`);
  }
  if (day > max) {
    throw badRequest(next?.date === max
      ? `Invoice date cannot be after ${displayDay(max)}, the date of the next invoice ${next.invoiceNumber}`
      : `Invoice date cannot be after ${displayDay(max)}`);
  }
}

module.exports = { dayKey, today, parseDay, toStoredDate, financialYearOf, getDateWindow, assertDateInWindow, badRequest };
