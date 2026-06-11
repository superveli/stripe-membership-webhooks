/**
 * webhookMiddleware.js
 *
 * Express middleware for Stripe webhook signature verification.
 *
 * CRITICAL: Express must receive the RAW request body (Buffer) before
 * JSON parsing for crypto verification to work. This middleware mounts
 * before express.json() and reads the raw body directly.
 *
 * Security guarantees:
 *   - Rejects requests without a Stripe-Signature header
 *   - Rejects replayed events older than 300 seconds (Stripe's default tolerance)
 *   - Rejects requests with invalid HMAC signatures
 *   - All rejections return 400 with a non-informative error message
 */

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const logger = require('../utils/logger');

/**
 * Middleware: verify Stripe webhook signature.
 * Attaches the verified `stripeEvent` to `req` on success.
 */
function verifyStripeSignature(req, res, next) {
  const sig = req.headers['stripe-signature'];

  if (!sig) {
    logger.warn('Webhook received without Stripe-Signature header', {
      ip: req.ip,
      path: req.path,
    });
    return res.status(400).json({ error: 'Missing signature' });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret || webhookSecret === 'whsec_YOUR_WEBHOOK_SECRET_HERE') {
    logger.error('STRIPE_WEBHOOK_SECRET is not configured');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  let event;
  try {
    // req.rawBody is set by the bodyParser config in server.js
    event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
  } catch (err) {
    logger.warn('Webhook signature verification failed', {
      error: err.message,
      ip: req.ip,
    });
    // Return 400 — Stripe will not retry 4xx responses
    return res.status(400).json({ error: 'Invalid signature' });
  }

  req.stripeEvent = event;
  next();
}

module.exports = { verifyStripeSignature };
