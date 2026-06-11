/**
 * database.js — SQLite schema and initialization
 *
 * Tables:
 *   users            — core user accounts with membership tier
 *   subscriptions    — Stripe subscription mirror
 *   webhook_events   — idempotency log for processed Stripe events
 *   membership_history — audit trail of all tier changes
 *   analytics_events — outbound analytics queue / log
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');

let db;

function getDb() {
  if (!db) {
    const dbPath = process.env.DATABASE_PATH || './data/membership.db';
    const dbDir = path.dirname(dbPath);

    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');   // Write-ahead logging for concurrency
    db.pragma('foreign_keys = ON');
    initializeSchema(db);
    logger.info(`Database initialized at ${dbPath}`);
  }
  return db;
}

function initializeSchema(db) {
  db.exec(`
    -- --------------------------------------------------------
    -- users: core account table
    -- --------------------------------------------------------
    CREATE TABLE IF NOT EXISTS users (
      id                  TEXT PRIMARY KEY,
      email               TEXT UNIQUE NOT NULL,
      name                TEXT NOT NULL,
      tier                TEXT NOT NULL DEFAULT 'free'
                            CHECK(tier IN ('free', 'premium')),

      -- Stripe customer mirror
      stripe_customer_id  TEXT UNIQUE,

      -- Active subscription snapshot (denormalized for fast reads)
      stripe_subscription_id        TEXT,
      subscription_status           TEXT,
      current_period_start          INTEGER,  -- unix timestamp
      current_period_end            INTEGER,  -- unix timestamp
      cancel_at_period_end          INTEGER DEFAULT 0,

      -- Metadata
      premium_since       INTEGER,   -- unix timestamp of first upgrade
      created_at          INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at          INTEGER NOT NULL DEFAULT (unixepoch())
    );

    -- --------------------------------------------------------
    -- subscriptions: full Stripe subscription mirror
    -- --------------------------------------------------------
    CREATE TABLE IF NOT EXISTS subscriptions (
      id                    TEXT PRIMARY KEY,   -- Stripe sub ID
      user_id               TEXT NOT NULL REFERENCES users(id),
      stripe_customer_id    TEXT NOT NULL,
      status                TEXT NOT NULL,      -- active, canceled, past_due, etc.
      price_id              TEXT,
      product_id            TEXT,
      current_period_start  INTEGER,
      current_period_end    INTEGER,
      cancel_at_period_end  INTEGER DEFAULT 0,
      canceled_at           INTEGER,
      ended_at              INTEGER,
      trial_start           INTEGER,
      trial_end             INTEGER,
      metadata              TEXT,              -- JSON blob
      created_at            INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at            INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id
      ON subscriptions(user_id);

    -- --------------------------------------------------------
    -- webhook_events: idempotency store
    -- --------------------------------------------------------
    CREATE TABLE IF NOT EXISTS webhook_events (
      event_id      TEXT PRIMARY KEY,   -- Stripe event ID (evt_...)
      event_type    TEXT NOT NULL,
      processed_at  INTEGER NOT NULL DEFAULT (unixepoch()),
      status        TEXT NOT NULL DEFAULT 'processed'
                      CHECK(status IN ('processed', 'failed', 'skipped')),
      error_message TEXT,
      duration_ms   INTEGER,
      payload       TEXT               -- raw JSON for debugging
    );

    -- --------------------------------------------------------
    -- membership_history: full audit trail
    -- --------------------------------------------------------
    CREATE TABLE IF NOT EXISTS membership_history (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id         TEXT NOT NULL REFERENCES users(id),
      from_tier       TEXT NOT NULL,
      to_tier         TEXT NOT NULL,
      reason          TEXT NOT NULL,   -- e.g. 'subscription.created', 'subscription.deleted'
      stripe_event_id TEXT,
      subscription_id TEXT,
      metadata        TEXT,            -- JSON
      created_at      INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_membership_history_user_id
      ON membership_history(user_id);

    -- --------------------------------------------------------
    -- analytics_events: outbound event log
    -- --------------------------------------------------------
    CREATE TABLE IF NOT EXISTS analytics_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      event_name    TEXT NOT NULL,
      user_id       TEXT,
      properties    TEXT,             -- JSON
      sent_at       INTEGER NOT NULL DEFAULT (unixepoch()),
      status        TEXT NOT NULL DEFAULT 'sent'
                      CHECK(status IN ('sent', 'failed', 'queued'))
    );

    CREATE INDEX IF NOT EXISTS idx_analytics_events_user_id
      ON analytics_events(user_id);
  `);
}

// ----------------------------------------------------------------
// Seed demo users for development / testing
// ----------------------------------------------------------------
function seedDemoUsers() {
  const db = getDb();
  const count = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  if (count > 0) return;

  const { v4: uuidv4 } = require('uuid');
  const insert = db.prepare(`
    INSERT INTO users (id, email, name, stripe_customer_id, tier)
    VALUES (?, ?, ?, ?, ?)
  `);

  const users = [
    [uuidv4(), 'alex@trailblaze.dev', 'Alex Chen', 'cus_demo_001', 'free'],
    [uuidv4(), 'morgan@trailblaze.dev', 'Morgan Silva', 'cus_demo_002', 'premium'],
    [uuidv4(), 'casey@trailblaze.dev', 'Casey Park', 'cus_demo_003', 'free'],
    [uuidv4(), 'taylor@trailblaze.dev', 'Taylor Reyes', 'cus_demo_004', 'free'],
    [uuidv4(), 'jordan@trailblaze.dev', 'Jordan Nguyen', 'cus_demo_005', 'premium'],
  ];

  const insertMany = db.transaction((rows) => rows.forEach(u => insert.run(...u)));
  insertMany(users);
  logger.info('Demo users seeded');
}

module.exports = { getDb, seedDemoUsers };
