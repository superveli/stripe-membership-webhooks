/**
 * webhookEndpoint.test.js
 *
 * Integration tests for the POST /webhooks/stripe endpoint.
 * Tests signature verification, idempotency, and HTTP response codes.
 */

process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = ':memory:';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_for_tests_only';
process.env.SEGMENT_WRITE_KEY = '';
process.env.MAILCHIMP_API_KEY = '';

const request = require('supertest');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { app, server } = require('../../src/server');
const { getDb } = require('../../src/models/database');

afterAll(() => server.close());

afterEach(() => {
  const db = getDb();
  db.prepare('DELETE FROM users').run();
  db.prepare('DELETE FROM subscriptions').run();
  db.prepare('DELETE FROM webhook_events').run();
  db.prepare('DELETE FROM membership_history').run();
  db.prepare('DELETE FROM analytics_events').run();
});

function signPayload(payload) {
  const payloadStr = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const sig = stripe.webhooks.generateTestHeaderString({
    payload: payloadStr,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
    timestamp,
  });
  return { payloadStr, sig };
}

describe('POST /webhooks/stripe', () => {
  it('returns 400 when Stripe-Signature header is missing', async () => {
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/signature/i);
  });

  it('returns 400 when signature is invalid', async () => {
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 'invalid_sig')
      .send('{}');
    expect(res.status).toBe(400);
  });

  it('returns 200 for unhandled event types (no retry)', async () => {
    const payload = { id: 'evt_test_unhandled', type: 'charge.succeeded', data: { object: {} } };
    const { payloadStr, sig } = signPayload(payload);

    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(payloadStr);

    expect(res.status).toBe(200);
    expect(res.body.handled).toBe(false);
  });

  it('returns 200 on duplicate event (idempotency)', async () => {
    const db = getDb();
    const eventId = 'evt_duplicate_test';
    db.prepare("INSERT INTO webhook_events (event_id, event_type, status) VALUES (?, ?, 'processed')")
      .run(eventId, 'customer.subscription.created');

    const payload = {
      id: eventId,
      type: 'customer.subscription.created',
      data: { object: { id: 'sub_1', customer: 'cus_1', status: 'active' } },
    };
    const { payloadStr, sig } = signPayload(payload);

    const res = await request(app)
      .post('/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig)
      .send(payloadStr);

    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(true);
  });

  it('webhook health endpoint returns handler list', async () => {
    const res = await request(app).get('/webhooks/stripe/health');
    expect(res.status).toBe(200);
    expect(res.body.handledEvents).toContain('customer.subscription.created');
    expect(res.body.handledEvents).toContain('customer.subscription.deleted');
  });
});

describe('GET /api/stats', () => {
  it('returns membership stats', async () => {
    const res = await request(app).get('/api/stats');
    expect(res.status).toBe(200);
    expect(res.body.membership).toBeDefined();
    expect(res.body.webhooks).toBeDefined();
  });
});
