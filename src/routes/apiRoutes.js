/**
 * apiRoutes.js
 *
 * REST API for the admin dashboard and client application.
 * These endpoints are for display/management — Stripe webhooks
 * remain the authoritative source for all membership state changes.
 */

const express = require('express');
const router = express.Router();
const { getDb } = require('../models/database');
const { getStats } = require('../services/idempotencyService');
const logger = require('../utils/logger');

// ── Dashboard Stats ──────────────────────────────────────────────────────────

router.get('/stats', (req, res) => {
  const db = getDb();

  const tierBreakdown = db.prepare(`
    SELECT tier, COUNT(*) as count FROM users GROUP BY tier
  `).all();

  const recentHistory = db.prepare(`
    SELECT mh.*, u.email, u.name
    FROM membership_history mh
    JOIN users u ON mh.user_id = u.id
    ORDER BY mh.created_at DESC
    LIMIT 10
  `).all();

  const webhookStats = getStats();

  const analyticsBreakdown = db.prepare(`
    SELECT event_name, COUNT(*) as count, status
    FROM analytics_events
    GROUP BY event_name, status
    ORDER BY count DESC
  `).all();

  const revenueEvents = db.prepare(`
    SELECT COUNT(*) as count FROM analytics_events
    WHERE event_name = 'subscription_created'
  `).get();

  const renewalEvents = db.prepare(`
    SELECT COUNT(*) as count FROM analytics_events
    WHERE event_name = 'subscription_renewed'
  `).get();

  res.json({
    membership: {
      tiers: tierBreakdown,
      totalUsers: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
      premiumCount: db.prepare("SELECT COUNT(*) as c FROM users WHERE tier = 'premium'").get().c,
    },
    conversions: {
      total: revenueEvents.count,
      renewals: renewalEvents.count,
    },
    webhooks: webhookStats,
    analytics: analyticsBreakdown,
    recentActivity: recentHistory,
  });
});

// ── Users ────────────────────────────────────────────────────────────────────

router.get('/users', (req, res) => {
  const db = getDb();
  const { tier, search } = req.query;

  let query = 'SELECT * FROM users';
  const params = [];
  const conditions = [];

  if (tier) { conditions.push('tier = ?'); params.push(tier); }
  if (search) {
    conditions.push('(email LIKE ? OR name LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }

  if (conditions.length) query += ' WHERE ' + conditions.join(' AND ');
  query += ' ORDER BY created_at DESC LIMIT 100';

  const users = db.prepare(query).all(...params);
  res.json({ users, count: users.length });
});

router.get('/users/:id', (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const history = db.prepare(`
    SELECT * FROM membership_history WHERE user_id = ? ORDER BY created_at DESC
  `).all(req.params.id);

  const subscription = user.stripe_subscription_id
    ? db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(user.stripe_subscription_id)
    : null;

  const analyticsEvents = db.prepare(`
    SELECT * FROM analytics_events WHERE user_id = ? ORDER BY sent_at DESC LIMIT 20
  `).all(req.params.id);

  res.json({ user, history, subscription, analyticsEvents });
});

// ── Webhook Event Log ────────────────────────────────────────────────────────

router.get('/webhook-events', (req, res) => {
  const db = getDb();
  const { status, limit = 50 } = req.query;

  let query = 'SELECT * FROM webhook_events';
  const params = [];

  if (status) {
    query += ' WHERE status = ?';
    params.push(status);
  }

  query += ' ORDER BY processed_at DESC LIMIT ?';
  params.push(Number(limit));

  const events = db.prepare(query).all(...params);
  res.json({ events, count: events.length });
});

// ── Membership History ────────────────────────────────────────────────────────

router.get('/membership-history', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT mh.*, u.email, u.name
    FROM membership_history mh
    JOIN users u ON mh.user_id = u.id
    ORDER BY mh.created_at DESC
    LIMIT 100
  `).all();
  res.json({ history: rows });
});

// ── Analytics Events ──────────────────────────────────────────────────────────

router.get('/analytics-events', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT ae.*, u.email, u.name
    FROM analytics_events ae
    LEFT JOIN users u ON ae.user_id = u.id
    ORDER BY ae.sent_at DESC
    LIMIT 100
  `).all();
  res.json({ events: rows });
});

// ── Subscriptions ─────────────────────────────────────────────────────────────

router.get('/subscriptions', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT s.*, u.email, u.name, u.tier
    FROM subscriptions s
    JOIN users u ON s.user_id = u.id
    ORDER BY s.updated_at DESC
    LIMIT 100
  `).all();
  res.json({ subscriptions: rows });
});

module.exports = router;
