/**
 * webhookHandlers.test.js
 *
 * Tests for subscription lifecycle webhook handlers.
 * Uses an in-memory SQLite database (no side effects on real data).
 */

process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = ':memory:';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fake';
process.env.SEGMENT_WRITE_KEY = '';
process.env.MAILCHIMP_API_KEY = '';

const { getDb } = require('../../src/models/database');
const membershipService = require('../../src/services/membershipService');
const {
  handleSubscriptionCreated,
  handleSubscriptionUpdated,
  handleSubscriptionDeleted,
  handleInvoicePaymentSucceeded,
  handleInvoicePaymentFailed,
} = require('../../src/webhooks/subscriptionHandlers');

// ── Test fixtures ────────────────────────────────────────────────

const TEST_CUSTOMER_ID = 'cus_test_001';
const TEST_SUB_ID = 'sub_test_001';
let testUserId;

function makeSubscription(overrides = {}) {
  return {
    id: TEST_SUB_ID,
    customer: TEST_CUSTOMER_ID,
    status: 'active',
    current_period_start: Math.floor(Date.now() / 1000),
    current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    items: { data: [{ price: { id: 'price_test', product: 'prod_test' } }] },
    metadata: {},
    ...overrides,
  };
}

function makeEvent(type, object, previousAttributes = {}) {
  return {
    id: `evt_test_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    type,
    created: Math.floor(Date.now() / 1000),
    data: { object, previous_attributes: previousAttributes },
  };
}

// ── Setup ────────────────────────────────────────────────────────

beforeEach(() => {
  // Seed a test user
  const db = getDb();
  const { v4: uuidv4 } = require('uuid');
  testUserId = uuidv4();
  db.prepare(`
    INSERT INTO users (id, email, name, stripe_customer_id, tier)
    VALUES (?, ?, ?, ?, ?)
  `).run(testUserId, 'test@example.com', 'Test User', TEST_CUSTOMER_ID, 'free');
});

afterEach(() => {
  const db = getDb();
  db.prepare('DELETE FROM users').run();
  db.prepare('DELETE FROM subscriptions').run();
  db.prepare('DELETE FROM membership_history').run();
  db.prepare('DELETE FROM webhook_events').run();
  db.prepare('DELETE FROM analytics_events').run();
});

// ── subscription.created ─────────────────────────────────────────

describe('handleSubscriptionCreated', () => {
  it('upgrades a free user to premium on active subscription', async () => {
    const event = makeEvent('customer.subscription.created', makeSubscription({ status: 'active' }));
    const result = await handleSubscriptionCreated(event);

    expect(result.action).toBe('upgraded_to_premium');
    expect(result.userId).toBe(testUserId);

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.tier).toBe('premium');
    expect(user.stripe_subscription_id).toBe(TEST_SUB_ID);
    expect(user.subscription_status).toBe('active');
    expect(user.premium_since).toBeTruthy();
  });

  it('upgrades on trialing status', async () => {
    const event = makeEvent('customer.subscription.created', makeSubscription({ status: 'trialing' }));
    const result = await handleSubscriptionCreated(event);
    expect(result.action).toBe('upgraded_to_premium');
  });

  it('skips incomplete subscriptions (payment not yet confirmed)', async () => {
    const event = makeEvent('customer.subscription.created', makeSubscription({ status: 'incomplete' }));
    const result = await handleSubscriptionCreated(event);
    expect(result.skipped).toBe(true);

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.tier).toBe('free'); // unchanged
  });

  it('writes membership history on first upgrade', async () => {
    const event = makeEvent('customer.subscription.created', makeSubscription());
    await handleSubscriptionCreated(event);

    const db = getDb();
    const history = db.prepare('SELECT * FROM membership_history WHERE user_id = ?').all(testUserId);
    expect(history).toHaveLength(1);
    expect(history[0].from_tier).toBe('free');
    expect(history[0].to_tier).toBe('premium');
  });

  it('does not duplicate history for already-premium users', async () => {
    const db = getDb();
    db.prepare("UPDATE users SET tier = 'premium' WHERE id = ?").run(testUserId);

    const event = makeEvent('customer.subscription.created', makeSubscription());
    await handleSubscriptionCreated(event);

    const history = db.prepare('SELECT * FROM membership_history WHERE user_id = ?').all(testUserId);
    expect(history).toHaveLength(0); // already premium, no history entry
  });

  it('throws if user not found for customer ID', async () => {
    const event = makeEvent('customer.subscription.created', makeSubscription({ customer: 'cus_unknown' }));
    await expect(handleSubscriptionCreated(event)).rejects.toThrow('No user found for Stripe customer');
  });

  it('creates subscription mirror record', async () => {
    const event = makeEvent('customer.subscription.created', makeSubscription());
    await handleSubscriptionCreated(event);

    const db = getDb();
    const sub = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(TEST_SUB_ID);
    expect(sub).toBeTruthy();
    expect(sub.user_id).toBe(testUserId);
    expect(sub.status).toBe('active');
  });
});

// ── subscription.updated ─────────────────────────────────────────

describe('handleSubscriptionUpdated', () => {
  beforeEach(async () => {
    // Start each test with user already premium
    const db = getDb();
    db.prepare("UPDATE users SET tier = 'premium', stripe_subscription_id = ? WHERE id = ?")
      .run(TEST_SUB_ID, testUserId);
  });

  it('reactivates premium when status changes to active', async () => {
    const event = makeEvent(
      'customer.subscription.updated',
      makeSubscription({ status: 'active' }),
      { status: 'past_due' }
    );
    const result = await handleSubscriptionUpdated(event);
    expect(result.action).toBe('reactivated_premium');
  });

  it('reverts to free when status changes from active to past_due', async () => {
    const event = makeEvent(
      'customer.subscription.updated',
      makeSubscription({ status: 'past_due' }),
      { status: 'active' }
    );
    const result = await handleSubscriptionUpdated(event);
    expect(result.action).toBe('reverted_to_free');

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.tier).toBe('free');
  });

  it('records cancellation scheduling when cancel_at_period_end toggled', async () => {
    const event = makeEvent(
      'customer.subscription.updated',
      makeSubscription({ cancel_at_period_end: true }),
      { cancel_at_period_end: false }
    );
    const result = await handleSubscriptionUpdated(event);
    expect(result.action).toBe('cancel_at_period_end_updated');

    // User stays premium — cancellation hasn't happened yet
    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.tier).toBe('premium');
    expect(user.cancel_at_period_end).toBe(1);
  });

  it('syncs snapshot for unrelated field changes', async () => {
    const newPeriodEnd = Math.floor(Date.now() / 1000) + 60 * 86400;
    const event = makeEvent(
      'customer.subscription.updated',
      makeSubscription({ current_period_end: newPeriodEnd }),
      {}
    );
    const result = await handleSubscriptionUpdated(event);
    expect(result.action).toBe('subscription_snapshot_synced');

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.current_period_end).toBe(newPeriodEnd);
  });
});

// ── subscription.deleted ─────────────────────────────────────────

describe('handleSubscriptionDeleted', () => {
  beforeEach(() => {
    const db = getDb();
    db.prepare("UPDATE users SET tier = 'premium', stripe_subscription_id = ? WHERE id = ?")
      .run(TEST_SUB_ID, testUserId);
  });

  it('reverts premium user to free tier on deletion', async () => {
    const event = makeEvent('customer.subscription.deleted', makeSubscription({ status: 'canceled' }));
    const result = await handleSubscriptionDeleted(event);

    expect(result.action).toBe('reverted_to_free');

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.tier).toBe('free');
  });

  it('preserves historical premium_since for reporting', async () => {
    const premiumTs = Math.floor(Date.now() / 1000) - 90 * 86400;
    const db = getDb();
    db.prepare('UPDATE users SET premium_since = ? WHERE id = ?').run(premiumTs, testUserId);

    const event = makeEvent('customer.subscription.deleted', makeSubscription({ status: 'canceled' }));
    await handleSubscriptionDeleted(event);

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.premium_since).toBe(premiumTs); // preserved
    expect(user.tier).toBe('free');
  });

  it('writes membership history on downgrade', async () => {
    const event = makeEvent('customer.subscription.deleted', makeSubscription({ status: 'canceled' }));
    await handleSubscriptionDeleted(event);

    const db = getDb();
    const history = db.prepare('SELECT * FROM membership_history WHERE user_id = ?').all(testUserId);
    expect(history).toHaveLength(1);
    expect(history[0].from_tier).toBe('premium');
    expect(history[0].to_tier).toBe('free');
    expect(history[0].reason).toBe('subscription_deleted');
  });

  it('does not add history if user already free', async () => {
    const db = getDb();
    db.prepare("UPDATE users SET tier = 'free' WHERE id = ?").run(testUserId);

    const event = makeEvent('customer.subscription.deleted', makeSubscription({ status: 'canceled' }));
    await handleSubscriptionDeleted(event);

    const history = db.prepare('SELECT * FROM membership_history WHERE user_id = ?').all(testUserId);
    expect(history).toHaveLength(0);
  });
});

// ── invoice.payment_succeeded ────────────────────────────────────

describe('handleInvoicePaymentSucceeded', () => {
  it('tracks renewal analytics for subscription_cycle invoices', async () => {
    const event = makeEvent('invoice.payment_succeeded', {
      id: 'in_test_001',
      subscription: TEST_SUB_ID,
      customer: TEST_CUSTOMER_ID,
      billing_reason: 'subscription_cycle',
      amount_paid: 1999,
      currency: 'usd',
    });

    const result = await handleInvoicePaymentSucceeded(event);
    expect(result.action).toBe('payment_recorded');
    expect(result.billingReason).toBe('subscription_cycle');
  });

  it('skips non-subscription invoices', async () => {
    const event = makeEvent('invoice.payment_succeeded', {
      id: 'in_test_002',
      subscription: null,
      customer: TEST_CUSTOMER_ID,
      billing_reason: 'manual',
      amount_paid: 500,
    });

    const result = await handleInvoicePaymentSucceeded(event);
    expect(result.skipped).toBe(true);
  });
});

// ── invoice.payment_failed ───────────────────────────────────────

describe('handleInvoicePaymentFailed', () => {
  it('logs payment failure without revoking access', async () => {
    const db = getDb();
    db.prepare("UPDATE users SET tier = 'premium' WHERE id = ?").run(testUserId);

    const event = makeEvent('invoice.payment_failed', {
      id: 'in_test_003',
      subscription: TEST_SUB_ID,
      customer: TEST_CUSTOMER_ID,
      attempt_count: 1,
      next_payment_attempt: Math.floor(Date.now() / 1000) + 86400,
    });

    const result = await handleInvoicePaymentFailed(event);
    expect(result.action).toBe('payment_failure_logged');

    // Premium access preserved — Stripe handles dunning
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(testUserId);
    expect(user.tier).toBe('premium');
  });
});

// ── Idempotency ──────────────────────────────────────────────────

describe('Idempotency', () => {
  it('does not create duplicate history on repeated upgrades with same event', async () => {
    const sub = makeSubscription();
    const event = makeEvent('customer.subscription.created', sub);

    // Process the same event twice
    await handleSubscriptionCreated(event);
    await handleSubscriptionCreated(event);

    const db = getDb();
    const history = db.prepare('SELECT * FROM membership_history WHERE user_id = ?').all(testUserId);
    // premium_since is set on first upgrade, history written only when tier changes
    // Second call: already premium → no new history row
    expect(history).toHaveLength(1);
  });
});
