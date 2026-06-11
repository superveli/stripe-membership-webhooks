/**
 * idempotencyService.js
 *
 * Prevents duplicate processing of Stripe webhook events.
 *
 * Stripe guarantees at-least-once delivery, meaning the same event
 * can arrive multiple times (network retries, Stripe retry policy).
 * This service tracks processed event IDs in SQLite so every event
 * is handled exactly once.
 *
 * Usage:
 *   const { markProcessing, markDone, markFailed, isProcessed } = require('./idempotencyService');
 *
 *   if (await isProcessed(eventId)) return res.sendStatus(200); // already handled
 *   await markProcessing(eventId, eventType);
 *   // ... do work ...
 *   await markDone(eventId, durationMs);
 */

const { getDb } = require('../models/database');
const logger = require('../utils/logger');

/**
 * Check if an event has already been processed successfully.
 * Returns false for 'failed' events so they can be retried.
 */
function isProcessed(eventId) {
  const db = getDb();
  const row = db.prepare(
    "SELECT status FROM webhook_events WHERE event_id = ? AND status = 'processed'"
  ).get(eventId);
  return !!row;
}

/**
 * Record the event as in-flight (status = 'processing').
 * Also stores a snapshot of the raw event for debugging.
 */
function markProcessing(eventId, eventType, rawPayload) {
  const db = getDb();
  db.prepare(`
    INSERT OR IGNORE INTO webhook_events (event_id, event_type, status, payload)
    VALUES (?, ?, 'processing', ?)
  `).run(eventId, eventType, rawPayload ? JSON.stringify(rawPayload).slice(0, 8192) : null);
}

/**
 * Mark the event as successfully processed.
 */
function markDone(eventId, durationMs) {
  const db = getDb();
  db.prepare(`
    UPDATE webhook_events
    SET status = 'processed', duration_ms = ?, processed_at = unixepoch()
    WHERE event_id = ?
  `).run(durationMs, eventId);
}

/**
 * Mark the event as failed (will be retried by Stripe).
 */
function markFailed(eventId, errorMessage) {
  const db = getDb();
  db.prepare(`
    UPDATE webhook_events
    SET status = 'failed', error_message = ?
    WHERE event_id = ?
  `).run(String(errorMessage).slice(0, 500), eventId);
  logger.error('Webhook event marked as failed', { eventId, errorMessage });
}

/**
 * Mark the event as intentionally skipped (unhandled type, etc.)
 */
function markSkipped(eventId, reason) {
  const db = getDb();
  db.prepare(`
    INSERT INTO webhook_events (event_id, event_type, status, error_message)
    VALUES (?, 'unknown', 'skipped', ?)
    ON CONFLICT(event_id) DO UPDATE SET status = 'skipped', error_message = excluded.error_message
  `).run(eventId, reason);
}

/**
 * Return recent event processing stats.
 */
function getStats() {
  const db = getDb();
  return {
    total: db.prepare('SELECT COUNT(*) as c FROM webhook_events').get().c,
    processed: db.prepare("SELECT COUNT(*) as c FROM webhook_events WHERE status = 'processed'").get().c,
    failed: db.prepare("SELECT COUNT(*) as c FROM webhook_events WHERE status = 'failed'").get().c,
    skipped: db.prepare("SELECT COUNT(*) as c FROM webhook_events WHERE status = 'skipped'").get().c,
    recent: db.prepare(`
      SELECT event_id, event_type, status, duration_ms, processed_at
      FROM webhook_events
      ORDER BY processed_at DESC LIMIT 20
    `).all(),
  };
}

module.exports = { isProcessed, markProcessing, markDone, markFailed, markSkipped, getStats };
