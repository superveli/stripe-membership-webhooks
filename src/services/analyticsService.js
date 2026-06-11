/**
 * analyticsService.js
 *
 * Sends membership lifecycle events to an analytics platform.
 * Configured for Segment (analytics.js server-side) with an internal
 * SQLite event log as fallback/audit.
 *
 * All methods are safe to call from webhook handlers — failures are
 * logged and do not propagate, ensuring webhook reliability.
 */

const { getDb } = require('../models/database');
const logger = require('../utils/logger');

// Lazy-load axios to avoid startup cost

// using httpClient


}

/**
 * Track a membership lifecycle event.
 *
 * @param {Object} params
 * @param {string} params.event       — event name, e.g. 'subscription_created'
 * @param {string} params.userId      — internal user ID
 * @param {Object} params.properties  — arbitrary event properties
 */
async function track({ event, userId, properties = {} }) {
  const db = getDb();
  const sentAt = Math.floor(Date.now() / 1000);

  // ── 1. Always write to local event log ───────────────────────
  const logRow = db.prepare(`
    INSERT INTO analytics_events (event_name, user_id, properties, sent_at, status)
    VALUES (?, ?, ?, ?, 'queued')
  `).run(event, userId, JSON.stringify({ ...properties, timestamp: new Date().toISOString() }));

  const rowId = logRow.lastInsertRowid;

  // ── 2. Try to forward to Segment ─────────────────────────────
  const writeKey = process.env.SEGMENT_WRITE_KEY;

  if (!writeKey || writeKey.startsWith('your_')) {
    // No real key configured — mark as sent (dev/demo mode)
    db.prepare('UPDATE analytics_events SET status = ? WHERE id = ?').run('sent', rowId);
    logger.info('Analytics event recorded (demo mode)', { event, userId, properties });
    return;
  }

  try {
    await require('../utils/httpClient').post(
      'https://api.segment.io/v1/track',
      {
        userId,
        event,
        properties: {
          ...properties,
          platform: process.env.APP_NAME || 'TrailBlaze Outdoors',
        },
        timestamp: new Date().toISOString(),
        context: { library: { name: 'membership-webhooks', version: '1.0.0' } },
      },
      {
        auth: { username: writeKey, password: '' },
        timeout: 5000,
      }
    );

    db.prepare('UPDATE analytics_events SET status = ? WHERE id = ?').run('sent', rowId);
    logger.info('Analytics event sent to Segment', { event, userId });

  } catch (err) {
    db.prepare('UPDATE analytics_events SET status = ? WHERE id = ?').run('failed', rowId);
    logger.warn('Failed to send analytics event to Segment', {
      event, userId, error: err.message,
    });
    // Do NOT rethrow — analytics failure must not break webhook processing
  }
}

/**
 * Identify a user in Segment (called after profile changes).
 */
async function identify({ userId, traits }) {
  const writeKey = process.env.SEGMENT_WRITE_KEY;
  if (!writeKey || writeKey.startsWith('your_')) {
    logger.info('Analytics identify (demo mode)', { userId, traits });
    return;
  }

  try {
    await require('../utils/httpClient').post(
      'https://api.segment.io/v1/identify',
      { userId, traits, timestamp: new Date().toISOString() },
      { auth: { username: writeKey, password: '' }, timeout: 5000 }
    );
  } catch (err) {
    logger.warn('Failed to identify user in Segment', { userId, error: err.message });
  }
}

module.exports = { track, identify };
