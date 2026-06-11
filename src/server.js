/**
 * server.js — Express application entry point
 *
 * Architecture notes:
 *
 *  • Raw body capture: Stripe webhook verification requires the exact raw
 *    request bytes. We intercept the body before JSON parsing and attach
 *    it as req.rawBody for the webhook middleware.
 *
 *  • Route order matters:
 *      1. /webhooks/stripe  — raw body, no JSON parsing
 *      2. /api/*            — JSON parsing enabled
 *      3. /*                — static dashboard files
 */

require('dotenv').config();

const express = require('express');
const path = require('path');
const logger = require('./utils/logger');
const { getDb, seedDemoUsers } = require('./models/database');

const app = express();

// ── Body parsing ─────────────────────────────────────────────────────────────
// IMPORTANT: Webhook routes must receive the raw body buffer.
// We use a verify callback to capture it before JSON parsing.

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(express.urlencoded({ extended: true }));

// ── Security headers ──────────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  next();
});

// ── Request logging ───────────────────────────────────────────────────────────
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    logger.info(`${req.method} ${req.path}`, {
      status: res.statusCode,
      duration: Date.now() - start,
      ip: req.ip,
    });
  });
  next();
});

// ── Routes ─────────────────────────────────────────────────────────────────
const webhookRouter = require('./webhooks/webhookRouter');
const apiRoutes = require('./routes/apiRoutes');

app.use('/webhooks', webhookRouter);
app.use('/api', apiRoutes);

// ── Static dashboard ──────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, '../public')));

// Serve index.html for all unmatched routes (SPA fallback)
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../public', 'index.html'));
});

// ── Global error handler ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  logger.error('Unhandled error', { error: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

// Initialize DB and start server
getDb();
if (process.env.NODE_ENV !== 'test') {
  seedDemoUsers();
}

const server = app.listen(PORT, () => {
  logger.info(`Server running on port ${PORT}`, {
    env: process.env.NODE_ENV || 'development',
    dashboardUrl: `http://localhost:${PORT}`,
    webhookUrl: `http://localhost:${PORT}/webhooks/stripe`,
  });
  logger.info('Webhook endpoint ready — run: stripe listen --forward-to localhost:' + PORT + '/webhooks/stripe');
});

module.exports = { app, server };
