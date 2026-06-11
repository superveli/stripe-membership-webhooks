/**
 * membershipService.js
 *
 * Single source of truth for all membership tier transitions.
 * All changes go through here so history, analytics, and marketing
 * sync are never skipped.
 */

const { getDb } = require('../models/database');
const analyticsService = require('./analyticsService');
const marketingService = require('./marketingService');
const logger = require('../utils/logger');

/**
 * Upgrade a user to premium tier.
 *
 * @param {Object} params
 * @param {string} params.userId         — internal user ID
 * @param {string} params.stripeEventId  — Stripe event ID (for audit)
 * @param {Object} params.subscription   — Stripe subscription object
 */
async function upgradeToPremium({ userId, stripeEventId, subscription }) {
  const db = getDb();

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw new Error(`User not found: ${userId}`);

  const previousTier = user.tier;
  const nowTs = Math.floor(Date.now() / 1000);

  // ── 1. Update user record ──────────────────────────────────────
  db.prepare(`
    UPDATE users SET
      tier                    = 'premium',
      stripe_subscription_id  = ?,
      subscription_status     = ?,
      current_period_start    = ?,
      current_period_end      = ?,
      cancel_at_period_end    = ?,
      premium_since           = COALESCE(premium_since, ?),
      updated_at              = ?
    WHERE id = ?
  `).run(
    subscription.id,
    subscription.status,
    subscription.current_period_start,
    subscription.current_period_end,
    subscription.cancel_at_period_end ? 1 : 0,
    nowTs,
    nowTs,
    userId
  );

  // ── 2. Upsert subscription mirror ─────────────────────────────
  upsertSubscription(db, userId, subscription);

  // ── 3. Record membership history ──────────────────────────────
  if (previousTier !== 'premium') {
    db.prepare(`
      INSERT INTO membership_history
        (user_id, from_tier, to_tier, reason, stripe_event_id, subscription_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(userId, previousTier, 'premium', stripeEventId, stripeEventId, subscription.id);
  }

  logger.info('User upgraded to premium', {
    userId,
    subscriptionId: subscription.id,
    stripeEventId,
    previousTier,
  });

  // ── 4. Side effects (fire-and-forget, non-blocking) ───────────
  const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

  await Promise.allSettled([
    analyticsService.track({
      event: previousTier === 'premium'
        ? 'subscription_renewed'
        : 'subscription_created',
      userId,
      properties: {
        tier: 'premium',
        subscription_id: subscription.id,
        period_end: subscription.current_period_end,
        stripe_event_id: stripeEventId,
      },
    }),
    marketingService.syncContact({
      email: updatedUser.email,
      name: updatedUser.name,
      tier: 'premium',
      subscriptionId: subscription.id,
    }),
  ]);

  return updatedUser;
}

/**
 * Revert a user to free tier (cancellation / expiry).
 */
async function revertToFree({ userId, stripeEventId, subscription, reason }) {
  const db = getDb();

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw new Error(`User not found: ${userId}`);

  const previousTier = user.tier;
  const nowTs = Math.floor(Date.now() / 1000);

  // ── 1. Update user record ──────────────────────────────────────
  db.prepare(`
    UPDATE users SET
      tier                    = 'free',
      subscription_status     = ?,
      cancel_at_period_end    = 0,
      updated_at              = ?
    WHERE id = ?
  `).run(subscription?.status || 'canceled', nowTs, userId);

  // ── 2. Update subscription mirror ─────────────────────────────
  if (subscription) {
    upsertSubscription(db, userId, subscription);
  }

  // ── 3. History ────────────────────────────────────────────────
  if (previousTier !== 'free') {
    db.prepare(`
      INSERT INTO membership_history
        (user_id, from_tier, to_tier, reason, stripe_event_id, subscription_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      userId, previousTier, 'free',
      reason || stripeEventId,
      stripeEventId,
      subscription?.id || null
    );
  }

  logger.info('User reverted to free tier', { userId, stripeEventId, reason });

  // ── 4. Side effects ───────────────────────────────────────────
  const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

  await Promise.allSettled([
    analyticsService.track({
      event: 'subscription_canceled',
      userId,
      properties: {
        tier: 'free',
        subscription_id: subscription?.id,
        stripe_event_id: stripeEventId,
        reason,
      },
    }),
    marketingService.syncContact({
      email: updatedUser.email,
      name: updatedUser.name,
      tier: 'free',
      subscriptionId: null,
    }),
  ]);

  return updatedUser;
}

/**
 * Update subscription metadata without changing tier
 * (e.g. cancel_at_period_end toggled, payment method updated).
 */
function updateSubscriptionSnapshot({ userId, subscription }) {
  const db = getDb();
  const nowTs = Math.floor(Date.now() / 1000);

  db.prepare(`
    UPDATE users SET
      subscription_status   = ?,
      current_period_start  = ?,
      current_period_end    = ?,
      cancel_at_period_end  = ?,
      updated_at            = ?
    WHERE id = ?
  `).run(
    subscription.status,
    subscription.current_period_start,
    subscription.current_period_end,
    subscription.cancel_at_period_end ? 1 : 0,
    nowTs,
    userId
  );

  upsertSubscription(db, userId, subscription);
}

/**
 * Resolve internal user ID from a Stripe customer ID.
 * Returns null if not found (caller should handle gracefully).
 */
function getUserByStripeCustomerId(stripeCustomerId) {
  const db = getDb();
  return db.prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(stripeCustomerId);
}

/**
 * Resolve internal user ID from a Stripe subscription ID.
 */
function getUserBySubscriptionId(subscriptionId) {
  const db = getDb();
  return db.prepare('SELECT * FROM users WHERE stripe_subscription_id = ?').get(subscriptionId);
}

// ── Helpers ─────────────────────────────────────────────────────

function upsertSubscription(db, userId, sub) {
  const nowTs = Math.floor(Date.now() / 1000);

  db.prepare(`
    INSERT INTO subscriptions
      (id, user_id, stripe_customer_id, status, price_id, product_id,
       current_period_start, current_period_end, cancel_at_period_end,
       canceled_at, ended_at, trial_start, trial_end, metadata, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status                = excluded.status,
      current_period_start  = excluded.current_period_start,
      current_period_end    = excluded.current_period_end,
      cancel_at_period_end  = excluded.cancel_at_period_end,
      canceled_at           = excluded.canceled_at,
      ended_at              = excluded.ended_at,
      metadata              = excluded.metadata,
      updated_at            = excluded.updated_at
  `).run(
    sub.id,
    userId,
    sub.customer,
    sub.status,
    sub.items?.data?.[0]?.price?.id || null,
    sub.items?.data?.[0]?.price?.product || null,
    sub.current_period_start,
    sub.current_period_end,
    sub.cancel_at_period_end ? 1 : 0,
    sub.canceled_at || null,
    sub.ended_at || null,
    sub.trial_start || null,
    sub.trial_end || null,
    JSON.stringify(sub.metadata || {}),
    nowTs
  );
}

module.exports = {
  upgradeToPremium,
  revertToFree,
  updateSubscriptionSnapshot,
  getUserByStripeCustomerId,
  getUserBySubscriptionId,
};
