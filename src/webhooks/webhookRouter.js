/**
 * webhookRouter.js
 *
 * Central event dispatcher for all incoming Stripe webhook events.
 *
 * Request flow:
 *   POST /webhooks/stripe
 *     → verifyStripeSignature (middleware)
 *     → isProcessed (idempotency check)
 *     → markProcessing
 *     → dispatch to handler
 *     → markDone / markFailed
 *     → respond 200
 *
 * Stripe expects a 2xx response within 30 seconds.
 * All handlers are async — errors are caught here and marked as failed
 * so Stripe will retry them (up to 3 days, exponential backoff).
 */

const express = require('express');
const router = express.Router();

const { verifyStripeSignature } = require('../middleware/webhookMiddleware');
const {
  isProcessed,
  markProcessing,
  markDone,
  markFailed,
  markSkipped,
} = require('../services/idempotencyService');

const {
  handleSubscriptionCreated,
  handleSubscriptionUpdated,
  handleSubscriptionDeleted,
  handleInvoicePaymentSucceeded,
  handleInvoicePaymentFailed,
} = require('./subscriptionHandlers');

const logger = require('../utils/logger');

// ── Event type → handler mapping ────────────────────────────────────────────

const EVENT_HANDLERS = {
  'customer.subscription.created':   handleSubscriptionCreated,
  'customer.subscription.updated':   handleSubscriptionUpdated,
  'customer.subscription.deleted':   handleSubscriptionDeleted,
  'invoice.payment_succeeded':       handleInvoicePaymentSucceeded,
  'invoice.payment_failed':          handleInvoicePaymentFailed,
};

// ── Main webhook endpoint ────────────────────────────────────────────────────

router.post('/stripe', verifyStripeSignature, async (req, res) => {
  const event = req.stripeEvent;
  const startTime = Date.now();

  logger.info('Webhook received', {
    eventId: event.id,
    type: event.type,
    created: event.created,
  });

  // ── Idempotency: skip if already processed successfully ─────────────────
  if (isProcessed(event.id)) {
    logger.info('Duplicate webhook event — skipping', { eventId: event.id });
    return res.status(200).json({ received: true, duplicate: true });
  }

  // ── Mark as in-flight ───────────────────────────────────────────────────
  markProcessing(event.id, event.type, event.data.object);

  // ── Dispatch to handler ─────────────────────────────────────────────────
  const handler = EVENT_HANDLERS[event.type];

  if (!handler) {
    logger.debug('Unhandled webhook event type', { type: event.type, eventId: event.id });
    markSkipped(event.id, `Unhandled event type: ${event.type}`);
    // Still return 200 so Stripe doesn't retry unhandled types
    return res.status(200).json({ received: true, handled: false });
  }

  try {
    const result = await handler(event);
    const duration = Date.now() - startTime;
    markDone(event.id, duration);

    logger.info('Webhook event processed', {
      eventId: event.id,
      type: event.type,
      duration,
      result,
    });

    return res.status(200).json({ received: true, result });

  } catch (err) {
    markFailed(event.id, err.message);

    logger.error('Webhook handler error', {
      eventId: event.id,
      type: event.type,
      error: err.message,
      stack: err.stack,
    });

    // Return 500 so Stripe retries the event
    return res.status(500).json({ error: 'Handler failed', retrying: true });
  }
});

// ── Health probe for webhook endpoint ───────────────────────────────────────
router.get('/stripe/health', (req, res) => {
  res.json({
    status: 'ok',
    handledEvents: Object.keys(EVENT_HANDLERS),
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;
