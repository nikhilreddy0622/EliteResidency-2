const express = require('express');
const mongoose = require('mongoose');
const Report = require('../models/Report');
const AuditLog = require('../models/AuditLog');
const Counter = require('../models/Counter');
const Customer = require('../models/Customer');
const { amountInWords } = require('../utils/amountInWords');
const { buildGstSalesWorkbook } = require('../utils/gstSalesWorkbook');
const { buildEInvoice, findEInvoiceProblems } = require('../utils/eInvoice');
const { dayKey, today, parseDay, toStoredDate, financialYearOf, getDateWindow, assertDateInWindow, badRequest } = require('../utils/invoiceDates');
const { protect, authorize } = require('../middleware/auth');

const router = express.Router();

// Starting tax rates for each template. Users can change them per invoice.
const defaultTaxRates = {
  gst: { cgstRate: 9, sgstRate: 9, igstRate: 0 },
  gst_returnable: { cgstRate: 2.5, sgstRate: 2.5, igstRate: 0 },
  non_gst: { cgstRate: 2.5, sgstRate: 2.5, igstRate: 0 }
};

const resolveTaxRates = (input, invoiceType) => {
  const rates = {};
  for (const [field, fallback] of Object.entries(defaultTaxRates[invoiceType])) {
    const value = input[field];
    const rate = value === undefined || value === null || value === '' ? fallback : Number(value);
    if (!Number.isFinite(rate) || rate < 0 || rate > 50) throw badRequest(`${field.slice(0, 4).toUpperCase()} rate must be between 0 and 50`);
    rates[field] = rate;
  }
  if (rates.igstRate > 0 && (rates.cgstRate > 0 || rates.sgstRate > 0)) throw badRequest('Use either CGST and SGST, or IGST, not both');
  return rates;
};

const buildCalculatedInvoice = (input) => {
  const invoiceType = input.invoiceType || 'gst';
  if (!defaultTaxRates[invoiceType]) throw badRequest('Invalid invoice type');
  const { cgstRate, sgstRate, igstRate } = resolveTaxRates(input, invoiceType);
  if (!Array.isArray(input.lineItems) || input.lineItems.length === 0) throw badRequest('At least one line item is required');

  const lineItems = input.lineItems.map((item, index) => {
    const quantity = Number(item.quantity);
    const rate = Number(item.rate);
    if (!item.description?.trim() || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(rate) || rate < 0) {
      throw badRequest(`Line item ${index + 1} is invalid`);
    }
    return { ...item, sno: index + 1, quantity, rate, amount: Number((quantity * rate).toFixed(2)) };
  });
  const totalAmount = Number(lineItems.reduce((sum, item) => sum + item.amount, 0).toFixed(2));
  // Under reverse charge the buyer pays the tax to the government directly, so
  // the invoice keeps the rate for GST filing but charges no tax.
  const taxOf = (rate) => (invoiceType === 'gst_returnable' ? 0 : Number((totalAmount * rate / 100).toFixed(2)));
  const cgstAmount = taxOf(cgstRate);
  const sgstAmount = taxOf(sgstRate);
  const igstAmount = taxOf(igstRate);
  const grandTotal = Math.round((totalAmount + cgstAmount + sgstAmount + igstAmount) * 100) / 100;
  const paidAmount = Math.min(Math.max(Number(input.paidAmount) || 0, 0), grandTotal);
  const balanceAmount = Number((grandTotal - paidAmount).toFixed(2));
  const paymentStatus = paidAmount === 0 ? 'pending' : balanceAmount === 0 ? 'paid' : 'partial';

  return {
    ...input,
    invoiceType,
    lineItems,
    totalAmount,
    cgstRate,
    cgstAmount,
    sgstRate,
    sgstAmount,
    igstRate,
    igstAmount,
    grandTotal,
    amountInWords: amountInWords(grandTotal),
    paidAmount,
    balanceAmount,
    paymentStatus
  };
};

// Invoices created before the GST-total correction can still be opened and
// printed safely. Repair their derived values the first time they are viewed.
const repairStoredTotals = async (report) => {
  // A locked reverse-charge invoice may already have been issued with tax in its
  // total. Never restate it just because someone opened it.
  if (report.isLocked && report.invoiceType === 'gst_returnable') return report;
  const recalculated = buildCalculatedInvoice(report.toObject());
  const derivedFields = ['lineItems', 'totalAmount', 'cgstRate', 'cgstAmount', 'sgstRate', 'sgstAmount', 'igstRate', 'igstAmount', 'grandTotal', 'amountInWords', 'paidAmount', 'balanceAmount', 'paymentStatus'];
  const isDifferent = derivedFields.some((field) => JSON.stringify(report[field]) !== JSON.stringify(recalculated[field]));
  if (!isDifferent) return report;

  derivedFields.forEach((field) => { report[field] = recalculated[field]; });
  await report.save();
  return report;
};

const saveCustomerDetails = async (partyDetails, lineItems, userId) => {
  if (!partyDetails?.name?.trim()) return;
  const details = {
    ...partyDetails,
    hsnCode: lineItems?.[0]?.hsnCode || '',
    lastModifiedBy: userId
  };
  const key = details.gstin?.trim()
    ? { gstin: details.gstin.trim().toUpperCase() }
    : { name: details.name.trim(), panNo: (details.panNo || '').trim().toUpperCase() };
  await Customer.findOneAndUpdate(key, { ...details, createdBy: userId }, { upsert: true, new: true, runValidators: true });
};

const buildReportQuery = (params, user) => {
  const { search, status, financialYear, startDate, endDate, partyName, loggerId, mine, paymentStatus, month } = params;
  const query = {};
  if (user.role === 'admin' && loggerId) query.createdBy = loggerId;
  if (user.role === 'logger' && mine === 'true') query.createdBy = user._id;
  if (search) query.$or = [{ invoiceNumber: { $regex: search, $options: 'i' } }, { 'partyDetails.name': { $regex: search, $options: 'i' } }];
  if (status) query.status = status;
  if (paymentStatus) query.paymentStatus = paymentStatus;
  if (financialYear) query.financialYear = financialYear;
  if (partyName) query['partyDetails.name'] = { $regex: partyName, $options: 'i' };
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const [year, monthNumber] = month.split('-').map(Number);
    query.invoiceDate = { $gte: new Date(Date.UTC(year, monthNumber - 1, 1)), $lt: new Date(Date.UTC(year, monthNumber, 1)) };
  } else if (startDate || endDate) {
    query.invoiceDate = {};
    if (startDate) query.invoiceDate.$gte = new Date(startDate);
    if (endDate) { const inclusiveEnd = new Date(endDate); inclusiveEnd.setUTCHours(23, 59, 59, 999); query.invoiceDate.$lte = inclusiveEnd; }
  }
  return query;
};

// Helper: Detect changes between old and new data
const detectChanges = (oldData, newData, prefix = '') => {
  const changes = [];
  const fieldsToTrack = [
    'invoiceDate', 'invoiceType', 'poNumber', 'vehicleNo', 'deliveryChallanNo', 'billType', 'deliveryAddress',
    'hsnCode', 'totalAmount', 'cgstRate', 'cgstAmount', 'sgstRate',
    'sgstAmount', 'igstRate', 'igstAmount', 'grandTotal', 'amountInWords',
    'notes', 'status'
  ];
  const nestedFields = ['partyDetails', 'companyDetails', 'bankDetails'];

  for (const field of fieldsToTrack) {
    const key = prefix ? `${prefix}.${field}` : field;
    // Dates arrive as 'YYYY-MM-DD' strings but are stored as Date objects.
    const normalise = (value) => (field === 'invoiceDate' && value ? dayKey(value) : String(value ?? ''));
    const oldVal = oldData[field];
    const newVal = newData[field];
    if (newVal !== undefined && normalise(oldVal) !== normalise(newVal)) {
      changes.push({ field: key, oldValue: oldVal, newValue: newVal });
    }
  }

  for (const nested of nestedFields) {
    if (newData[nested]) {
      for (const [subField, newVal] of Object.entries(newData[nested])) {
        const oldVal = oldData[nested] ? oldData[nested][subField] : undefined;
        if (newVal !== undefined && String(oldVal ?? '') !== String(newVal ?? '')) {
          changes.push({
            field: `${nested}.${subField}`,
            oldValue: oldVal,
            newValue: newVal
          });
        }
      }
    }
  }

  // Track line items changes
  if (newData.lineItems) {
    const oldItems = JSON.stringify(oldData.lineItems || []);
    const newItems = JSON.stringify(newData.lineItems);
    if (oldItems !== newItems) {
      changes.push({
        field: 'lineItems',
        oldValue: oldData.lineItems,
        newValue: newData.lineItems
      });
    }
  }

  return changes;
};

// @route   GET /api/reports
// @desc    Get all reports with filters
// @access  Private
router.get('/', protect, async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      status,
      financialYear,
      startDate,
      endDate,
      paymentStatus,
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = req.query;

    const query = buildReportQuery({ ...req.query, paymentStatus }, req.user);

    const sort = { [sortBy]: sortOrder === 'asc' ? 1 : -1 };

    const [total, reports] = await Promise.all([
      Report.countDocuments(query),
      Report.find(query)
      .populate('createdBy', 'name email')
      .populate('lastModifiedBy', 'name email')
      .populate('lockedBy', 'name email')
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(parseInt(limit))
      .lean()
    ]);

    res.json({
      success: true,
      data: reports,
      pagination: {
        total,
        page: parseInt(page),
        pages: Math.ceil(total / limit),
        limit: parseInt(limit)
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route GET /api/reports/export/gst-sales
// @desc Download the GST sales workbook for a date range or one selected month
// @access Admin and logger (viewers are intentionally excluded)
router.get('/export/gst-sales', protect, authorize('admin', 'logger'), async (req, res) => {
  try {
    const reports = await Report.find(buildReportQuery(req.query, req.user)).sort({ invoiceDate: 1, sequenceNumber: 1 });
    const workbook = await buildGstSalesWorkbook(reports, { month: req.query.month });
    const buffer = await workbook.xlsx.writeBuffer();
    const suffix = req.query.month || `${req.query.startDate || 'all'}_to_${req.query.endDate || 'all'}`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="GST-SALES-${suffix}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route   GET /api/reports/stats
// @desc    Get dashboard statistics
// @access  Private
router.get('/stats', protect, async (req, res) => {
  try {
    const ownershipQuery = {};
    const revenuePipeline = [
      { $match: ownershipQuery },
      { $group: { _id: null, total: { $sum: '$grandTotal' } } }
    ];
    const monthlyPipeline = [
      { $match: ownershipQuery },
      {
        $group: {
          _id: { year: { $year: '$invoiceDate' }, month: { $month: '$invoiceDate' } },
          total: { $sum: '$grandTotal' },
          count: { $sum: 1 }
        }
      },
      { $sort: { '_id.year': -1, '_id.month': -1 } },
      { $limit: 12 }
    ];
    const [totalReports, draftReports, lockedReports, revenueResult, recentReports, monthlyRevenue, recentActivity] = await Promise.all([
      Report.countDocuments(ownershipQuery),
      Report.countDocuments({ ...ownershipQuery, status: 'draft' }),
      Report.countDocuments({ ...ownershipQuery, status: 'locked' }),
      Report.aggregate(revenuePipeline),
      Report.find(ownershipQuery)
      .populate('createdBy', 'name')
      .sort({ createdAt: -1 })
      .limit(5)
      .lean(),
      Report.aggregate(monthlyPipeline),
      AuditLog.find()
      .populate('performedBy', 'name')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean()
    ]);
    const totalRevenue = revenueResult.length > 0 ? revenueResult[0].total : 0;

    res.json({
      success: true,
      data: {
        totalReports,
        draftReports,
        lockedReports,
        totalRevenue,
        recentReports,
        monthlyRevenue,
        recentActivity
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route   GET /api/reports/date-window
// @desc    Dates allowed for a new invoice, or for an existing one (?id=)
// @access  Private (admin, logger)
router.get('/date-window', protect, authorize('admin', 'logger'), async (req, res) => {
  try {
    let position = {};
    if (req.query.id) {
      const report = await Report.findById(req.query.id).select('sequenceNumber financialYear').lean();
      if (!report) return res.status(404).json({ success: false, message: 'Report not found' });
      position = report;
    }
    res.json({ success: true, data: { ...await getDateWindow(Report, position), today: today() } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route   GET /api/reports/:id
// @desc    Get single report
// @access  Private
router.get('/:id/e-invoice', protect, async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ success: false, message: 'Report not found' });

    await repairStoredTotals(report);
    const problems = findEInvoiceProblems(report);
    if (problems.length) {
      return res.status(400).json({ success: false, message: `The government portal would reject this e-invoice. ${problems.join('. ')}.`, problems });
    }
    const fileName = `E-INVOICE_${String(report.invoiceNumber).replace(/[^a-zA-Z0-9._-]/g, '-')}.json`;
    res.set({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fileName}"`
    });
    res.send(JSON.stringify([buildEInvoice(report)], null, 2));
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/:id', protect, async (req, res) => {
  try {
    const report = await Report.findById(req.params.id)
      .populate('createdBy', 'name email')
      .populate('lastModifiedBy', 'name email')
      .populate('lockedBy', 'name email');

    if (!report) {
      return res.status(404).json({ success: false, message: 'Report not found' });
    }

    await repairStoredTotals(report);

    res.json({ success: true, data: report });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route   POST /api/reports
// @desc    Create new report
// @access  Private (admin, logger)
router.post('/', protect, authorize('admin', 'logger'), async (req, res) => {
  try {
    const reportData = buildCalculatedInvoice(req.body);

    // Determine financial year
    const invoiceDay = reportData.invoiceDate ? parseDay(reportData.invoiceDate) : today();
    const invoiceDate = toStoredDate(invoiceDay);
    const financialYear = financialYearOf(invoiceDay);

    // Assigning a number and inserting the invoice are committed together. A
    // failed invoice write therefore cannot consume a number or create races.
    const session = await mongoose.startSession();
    let report;
    try {
      await session.withTransaction(async () => {
        const seqNum = await Counter.getNextSequence(financialYear, session);
        // Checked after the number is reserved, so two invoices saved together
        // cannot both be compared with the same previous invoice.
        assertDateInWindow(invoiceDay, await getDateWindow(Report, { sequenceNumber: seqNum }, session));
        const invoiceNumber = `${seqNum}/${financialYear}`;
        [report] = await Report.create([{
          ...reportData,
          invoiceNumber,
          sequenceNumber: seqNum,
          financialYear,
          invoiceDate,
          status: 'draft',
          isLocked: false,
          createdBy: req.user._id,
          lastModifiedBy: req.user._id
        }], { session });
      });
    } finally {
      await session.endSession();
    }

    // Create audit log entry
    await AuditLog.create({
      reportId: report._id,
      invoiceNumber: report.invoiceNumber,
      action: 'created',
      performedBy: req.user._id,
      version: 1,
      snapshot: report.toObject(),
      ipAddress: req.ip
    });
    await saveCustomerDetails(report.partyDetails, report.lineItems, req.user._id);

    const populatedReport = await Report.findById(report._id)
      .populate('createdBy', 'name email');

    res.status(201).json({ success: true, data: populatedReport });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message });
  }
});

// @route   PUT /api/reports/:id
// @desc    Update report
// @access  Private (admin, logger)
router.put('/:id', protect, authorize('admin', 'logger'), async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);

    if (!report) {
      return res.status(404).json({ success: false, message: 'Report not found' });
    }

    if (report.isLocked && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Report is locked. Only admin can modify locked reports.'
      });
    }

    if (req.user.role === 'logger' && String(report.createdBy) !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'You can only edit invoices you created' });
    }
    if (req.user.role === 'logger' && report.status !== 'draft') {
      return res.status(403).json({ success: false, message: 'Only draft invoices can be edited' });
    }

    // A logger may update invoice details, the date (within the order of invoice
    // numbers) and tax rates, but can never alter the lifecycle, number, ownership, or calculated values directly.
    const allowedLoggerFields = ['invoiceType', 'cgstRate', 'sgstRate', 'igstRate', 'partyDetails', 'poNumber', 'vehicleNo', 'deliveryChallanNo', 'billType', 'deliveryAddress', 'hsnCode', 'lineItems', 'bankDetails', 'notes'];
    const requestedData = req.user.role === 'logger'
      ? Object.fromEntries(allowedLoggerFields.filter((key) => req.body[key] !== undefined).map((key) => [key, req.body[key]]))
      : req.body;
    const current = report.toObject();
    // Switching template without giving rates starts from that template's rates.
    if (requestedData.invoiceType && requestedData.invoiceType !== report.invoiceType) {
      ['cgstRate', 'sgstRate', 'igstRate'].forEach((field) => delete current[field]);
    }
    const updatePayload = buildCalculatedInvoice({ ...current, ...requestedData });
    delete updatePayload._id;
    delete updatePayload.__v;
    delete updatePayload.invoiceDate;
    delete updatePayload.invoiceNumber;
    delete updatePayload.sequenceNumber;
    delete updatePayload.financialYear;
    delete updatePayload.createdBy;
    delete updatePayload.status;
    delete updatePayload.isLocked;

    // The number never changes, so the date must stay between the dates of the
    // invoices numbered before and after it. Unchanged dates are not re-checked,
    // which keeps older out-of-order invoices editable.
    if (req.body.invoiceDate) {
      const invoiceDay = parseDay(req.body.invoiceDate);
      if (invoiceDay !== dayKey(report.invoiceDate)) {
        assertDateInWindow(invoiceDay, await getDateWindow(Report, report));
        updatePayload.invoiceDate = toStoredDate(invoiceDay);
      }
    }

    const changes = detectChanges(report.toObject(), updatePayload);

    if (changes.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No changes detected'
      });
    }

    // Increment version
    const newVersion = report.version + 1;

    // Update report
    const updateData = {
      ...updatePayload,
      version: newVersion,
      lastModifiedBy: req.user._id
    };

    // Don't allow changing invoice number, lifecycle, ownership, or sequence
    delete updateData.invoiceNumber;
    delete updateData.sequenceNumber;
    delete updateData.financialYear;
    delete updateData.createdBy;
    delete updateData.status;
    delete updateData.isLocked;

    const updatedReport = await Report.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    )
      .populate('createdBy', 'name email')
      .populate('lastModifiedBy', 'name email')
      .populate('lockedBy', 'name email');

    // Create audit log entry
    await AuditLog.create({
      reportId: report._id,
      invoiceNumber: report.invoiceNumber,
      action: 'edited',
      performedBy: req.user._id,
      version: newVersion,
      changes,
      snapshot: updatedReport.toObject(),
      ipAddress: req.ip
    });
    await saveCustomerDetails(updatedReport.partyDetails, updatedReport.lineItems, req.user._id);

    res.json({ success: true, data: updatedReport });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message });
  }
});

// @route PUT /api/reports/:id/payment
// @desc Update collection state without changing the invoice itself
router.put('/:id/payment', protect, authorize('admin', 'logger'), async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ success: false, message: 'Report not found' });
    if (req.user.role === 'logger' && String(report.createdBy) !== String(req.user._id)) return res.status(403).json({ success: false, message: 'You can only update payment details for invoices you created' });
    const requestedStatus = req.body.paymentStatus;
    let paidAmount = Number(req.body.paidAmount);
    if (requestedStatus === 'paid') paidAmount = Number(report.grandTotal);
    if (requestedStatus === 'pending') paidAmount = 0;
    if (!Number.isFinite(paidAmount) || paidAmount < 0 || paidAmount > Number(report.grandTotal)) return res.status(400).json({ success: false, message: 'Paid amount must be between zero and the invoice total' });
    const balanceAmount = Number((Number(report.grandTotal) - paidAmount).toFixed(2));
    const paymentStatus = paidAmount === 0 ? 'pending' : balanceAmount === 0 ? 'paid' : 'partial';
    const updatedReport = await Report.findByIdAndUpdate(report._id, { paidAmount, balanceAmount, paymentStatus, lastModifiedBy: req.user._id }, { new: true, runValidators: true }).populate('createdBy', 'name email');
    await AuditLog.create({ reportId: report._id, invoiceNumber: report.invoiceNumber, action: 'payment_updated', performedBy: req.user._id, version: report.version, changes: [{ field: 'paymentStatus', oldValue: report.paymentStatus, newValue: paymentStatus }, { field: 'paidAmount', oldValue: report.paidAmount, newValue: paidAmount }], snapshot: updatedReport.toObject(), ipAddress: req.ip });
    res.json({ success: true, data: updatedReport });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route   PUT /api/reports/:id/lock
// @desc    Lock a draft permanently
// @access  Private (admin, owning logger)
router.put('/:id/lock', protect, authorize('admin', 'logger'), async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);

    if (!report) {
      return res.status(404).json({ success: false, message: 'Report not found' });
    }

    if (req.body.lock !== true) {
      return res.status(400).json({ success: false, message: 'Invoices can only be locked once confirmed' });
    }
    if (report.status !== 'draft' || report.isLocked) {
      return res.status(400).json({ success: false, message: 'Only a draft invoice can be locked' });
    }
    if (req.user.role === 'logger' && String(report.createdBy) !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'You can only lock invoices you created' });
    }

    const updatedReport = await Report.findByIdAndUpdate(
      req.params.id,
      {
        isLocked: true,
        status: 'locked',
        lockedBy: req.user._id,
        lockedAt: new Date(),
        lastModifiedBy: req.user._id
      },
      { new: true }
    )
      .populate('createdBy', 'name email')
      .populate('lastModifiedBy', 'name email')
      .populate('lockedBy', 'name email');

    // Create audit log entry
    await AuditLog.create({
      reportId: report._id,
      invoiceNumber: report.invoiceNumber,
      action: 'locked',
      performedBy: req.user._id,
      version: report.version,
      changes: [{ field: 'isLocked', oldValue: false, newValue: true }],
      snapshot: updatedReport.toObject(),
      ipAddress: req.ip
    });

    res.json({
      success: true,
      data: updatedReport,
      message: 'Invoice locked successfully'
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// @route   DELETE /api/reports/:id
// @desc    Delete report (soft - marks as deleted in audit)
// @access  Private (admin only)
router.delete('/:id', protect, authorize('admin'), async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);

    if (!report) {
      return res.status(404).json({ success: false, message: 'Report not found' });
    }

    // Create audit log before deletion
    await AuditLog.create({
      reportId: report._id,
      invoiceNumber: report.invoiceNumber,
      action: 'deleted',
      performedBy: req.user._id,
      version: report.version,
      snapshot: report.toObject(),
      ipAddress: req.ip
    });

    await Report.findByIdAndDelete(req.params.id);

    res.json({ success: true, message: 'Report deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
