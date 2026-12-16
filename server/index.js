import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from server/ dir first (local dev), then project root
dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config({ path: path.join(__dirname, '..', '.env') });

import pool, { nowIST } from './db.js';
import { verifyToken } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import firmRoutes from './routes/firms.js';
import callRoutes from './routes/calls.js';
import reminderRoutes from './routes/reminders.js';
import adminRoutes from './routes/admin.js';
import auditRoutes from './routes/audit.js';
import workQueueRoutes from './routes/workQueue.js';
import followupRoutes from './routes/followups.js'; // new All Calls page (/all-calls)
import reportRoutes from './routes/reports.js';     // Reports tab (/reports)
import dailyReportRoutes, { startDailyReportScheduler } from './routes/dailyReport.js'; // Daily KPI report (/daily-report)

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Public
app.use('/api/auth', authRoutes);

// Protected
app.use('/api/firms', verifyToken, firmRoutes);
app.use('/api/calls', verifyToken, callRoutes);
app.use('/api/reminders', verifyToken, reminderRoutes);
app.use('/api/admin', verifyToken, adminRoutes);
app.use('/api/audit', verifyToken, auditRoutes);
app.use('/api/work-queue', verifyToken, workQueueRoutes);
app.use('/api/followups', verifyToken, followupRoutes);
app.use('/api/reports', verifyToken, reportRoutes);
app.use('/api/daily-report', verifyToken, dailyReportRoutes);

// Claude connector — protected by the secret in the URL (MCP_SECRET), read-only.
// Must stay above the app.get('*') catch-all below.
// Loaded on first use, so a problem in the connector can never stop the CRM from starting.
app.all('/mcp/:key', async (req, res) => {
  try {
    const { mcpHandler } = await import('./routes/mcp.js');
    await mcpHandler(req, res);
  } catch (e) {
    console.error('Claude connector unavailable:', e.message);
    if (!res.headersSent) res.status(503).json({ error: 'Connector unavailable' });
  }
});

// Health check — also tests DB + audit insert
app.get('/api/health', async (_req, res) => {
  const status = { ok: true, db: false, audit: false, env: { DB_HOST: process.env.DB_HOST, DB_NAME: process.env.DB_NAME, DB_USER: process.env.DB_USER } };
  try {
    const [r] = await pool.query('SELECT 1 AS ping');
    status.db = r[0]?.ping === 1;
  } catch (e) { status.db = false; status.dbError = e.message; }
  try {
    await pool.query(
      `INSERT INTO audit_log (user_name, user_role, action, table_name, record_name, created_at) VALUES (?,?,?,?,?,?)`,
      ['system', 'system', 'health.check', 'audit_log', 'Health check test', nowIST()]
    );
    status.audit = true;
  } catch (e) { status.audit = false; status.auditError = e.message; }
  res.json(status);
});

// Serve built frontend in production
const distPath = path.join(__dirname, '..', 'dist');
app.use(express.static(distPath));
app.get('*', (_req, res) => {
  res.sendFile(path.join(distPath, 'index.html'));
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`DiTech FAO API running on http://localhost:${PORT}`));

// Scheduled Daily KPI report emails (checks every minute; needs SMTP_* set; KPI_SCHEDULER=off to stop)
startDailyReportScheduler();
