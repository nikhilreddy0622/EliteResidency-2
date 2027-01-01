const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const morgan = require('morgan');
require('dotenv').config();

const authRoutes = require('./routes/auth');
const reportRoutes = require('./routes/reports');
const auditLogRoutes = require('./routes/auditLogs');
const customerRoutes = require('./routes/customers');
const savedItemRoutes = require('./routes/savedItems');
const { seedCustomers } = require('./seedCustomers');
const Report = require('./models/Report');

const app = express();

const normalizeLegacyInvoices = async () => {
  // Legacy "finalized" documents are equivalent to confirmed invoices and are
  // migrated once to the new immutable locked state without touching their IDs.
  await Report.updateMany(
    { status: 'finalized' },
    { $set: { status: 'locked', isLocked: true } }
  );
};

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(morgan('dev'));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/audit-logs', auditLogRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/saved-items', savedItemRoutes);

// Root & Health check
app.get('/', (req, res) => {
  res.json({ message: 'Elite Residency API is running', status: 'ok' });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    success: false,
    message: 'Internal Server Error',
    error: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

const startServer = async () => {
  const PORT = process.env.PORT || 5000;
  // The temporary in-memory database is only for trying the app on a computer
  // without a database. A hosted server must never use it: invoices would look
  // saved and then vanish at the next restart.
  const hosted = process.env.NODE_ENV === 'production' || process.env.RENDER || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT;
  const missing = ['MONGODB_URI', 'JWT_SECRET'].filter((name) => !process.env[name]);
  if (hosted && missing.length) {
    console.error(`❌ Not starting: set ${missing.join(' and ')} in the hosting environment variables.`);
    process.exit(1);
  }

  if (process.env.MONGODB_URI) {
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
      await normalizeLegacyInvoices();
      await seedCustomers();
      // Shown so a move to a new server can be checked against the real data.
      const latest = await Report.findOne().sort({ sequenceNumber: -1 }).select('invoiceNumber').lean();
      console.log(`✅ MongoDB connected: database "${mongoose.connection.name}", ${await Report.countDocuments()} invoices, latest ${latest?.invoiceNumber || 'none'}`);
    } catch (err) {
      console.error('❌ Not starting: could not use the database in MONGODB_URI.', err.message);
      process.exit(1);
    }
  } else {
    console.warn('⚠️ MONGODB_URI is not set, using a temporary in-memory database...');
    const { MongoMemoryReplSet } = require('mongodb-memory-server');
    const mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);
    await normalizeLegacyInvoices();
    await seedCustomers();
    console.log(`✅ MongoDB Memory Server connected at ${mongoUri}`);
    
    // Seed database since it's a fresh in-memory instance
    try {
      const { execSync } = require('child_process');
      execSync('node seed-data.js', { env: { ...process.env, MONGODB_URI: mongoUri } });
      console.log('✅ Database seeded automatically.');
    } catch (e) {
      console.error('Failed to seed DB automatically:', e.message);
    }
  }

  app.listen(PORT, () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
  });
};

startServer();
