/**
 * subscriptionHandlers.js
 *
 * Handles all Stripe subscription lifecycle events.
 *
 * Event coverage:
 *   customer.subscription.created   → upgrade user to premium
 *   customer.subscription.updated   → sync status / handle renewals
 *   customer.subscription.deleted   → revert to free tier
 *   invoice.payment_succeeded       → confirm renewal, keep access active
 *   invoice.payment_failed          → log payment failure (grace period managed by Stripe)
 *   customer.subscription.trial_will_end → (hook for future notifications)
 *
 * Every handler is idempotent and safe to retry.
 */

const membershipService = require('../services/membershipService');
const analyticsService = require('../services/analyticsService');
const logger = require('../utils/logger');

// ── Subscription Created ─────────────────────────────────────────────────────

/**
 * Fired when a new subscription is created in Stripe.
 * This is the authoritative trigger for upgrading a user to premium.
 */
async function handleSubscriptionCreated(event) {
  const subscription = event.data.object;
  logger.info('Processing subscription.created', {
    subscriptionId: subscription.id,
    customerId: subscription.customer,
    status: subscription.status,
  });

  // Only activate for 'active' or 'trialing' — ignore 'incomplete'
  if (!['active', 'trialing'].includes(subscription.status)) {
    logger.info('Skipping subscription.created — status not active/trialing', {
      status: subscription.status,
      subscriptionId: subscription.id,
    });
    return { skipped: true, reason: `Status is ${subscription.status}` };
  }

  const user = membershipService.getUserByStripeCustomerId(subscription.customer);
  if (!user) {
    throw new Error(`No user found for Stripe customer: ${subscription.customer}`);
  }

  await membershipService.upgradeToPremium({
    userId: user.id,
    stripeEventId: event.id,
    subscription,
  });

  return { userId: user.id, action: 'upgraded_to_premium' };
}

// ── Subscription Updated ─────────────────────────────────────────────────────

/**
 * Fired on any subscription change: renewal, plan change, cancellation scheduling,
 * payment method update, or status change.
 */
async function handleSubscriptionUpdated(event) {
  const subscription = event.data.object;
  const previousAttributes = event.data.previous_attributes || {};

  logger.info('Processing subscription.updated', {
    subscriptionId: subscription.id,
    status: subscription.status,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    changedFields: Object.keys(previousAttributes),
  });

  const user = membershipService.getUserByStripeCustomerId(subscription.customer);
  if (!user) {
    throw new Error(`No user found for Stripe customer: ${subscription.customer}`);
  }

  // ── Case 1: Subscription became active (e.g. payment recovered) ───────────
  if (subscription.status === 'active' && previousAttributes.status &&
      previousAttributes.status !== 'active') {
    await membershipService.upgradeToPremium({
      userId: user.id,
      stripeEventId: event.id,
      subscription,
    });
    return { userId: user.id, action: 'reactivated_premium' };
  }

  // ── Case 2: Status moved to a non-active state ─────────────────────────────
  if (['canceled', 'unpaid', 'past_due'].includes(subscription.status) &&
      previousAttributes.status === 'active') {
    await membershipService.revertToFree({
      userId: user.id,
      stripeEventId: event.id,
      subscription,
      reason: `subscription_status_changed_to_${subscription.status}`,
    });
    return { userId: user.id, action: 'reverted_to_free', reason: subscription.status };
  }

  // ── Case 3: cancel_at_period_end toggled (scheduled cancellation) ──────────
  if ('cancel_at_period_end' in previousAttributes) {
    membershipService.updateSubscriptionSnapshot({ userId: user.id, subscription });

    await analyticsService.track({
      event: subscription.cancel_at_period_end
        ? 'subscription_cancellation_scheduled'
        : 'subscription_cancellation_reversed',
      userId: user.id,
      properties: {
        subscription_id: subscription.id,
        period_end: subscription.current_period_end,
        stripe_event_id: event.id,
      },
    });
    return { userId: user.id, action: 'cancel_at_period_end_updated' };
  }

  // ── Default: sync the subscription snapshot ────────────────────────────────
  membershipService.updateSubscriptionSnapshot({ userId: user.id, subscription });
  return { userId: user.id, action: 'subscription_snapshot_synced' };
}

// ── Subscription Deleted ─────────────────────────────────────────────────────

/**
 * Fired when a subscription is fully cancelled and ended.
 * This is the authoritative trigger for reverting to the free tier.
 */
async function handleSubscriptionDeleted(event) {
  const subscription = event.data.object;
  logger.info('Processing subscription.deleted', {
    subscriptionId: subscription.id,
    customerId: subscription.customer,
  });

  const user = membershipService.getUserByStripeCustomerId(subscription.customer);
  if (!user) {
    throw new Error(`No user found for Stripe customer: ${subscription.customer}`);
  }

  await membershipService.revertToFree({
    userId: user.id,
    stripeEventId: event.id,
    subscription,
    reason: 'subscription_deleted',
  });

  return { userId: user.id, action: 'reverted_to_free' };
}

// ── Invoice Payment Succeeded ────────────────────────────────────────────────

/**
 * Fired on successful payment, including renewals.
 * For renewals: keep access active and sync the new period dates.
 * For new subscriptions: the subscription.created event handles upgrade —
 * we just log a renewal analytics event here.
 */
async function handleInvoicePaymentSucceeded(event) {
  const invoice = event.data.object;

  // Only care about subscription invoices
  if (!invoice.subscription) {
    return { skipped: true, reason: 'Not a subscription invoice' };
  }

  logger.info('Processing invoice.payment_succeeded', {
    invoiceId: invoice.id,
    subscriptionId: invoice.subscription,
    billingReason: invoice.billing_reason,
    amount: invoice.amount_paid,
  });

  const user = membershipService.getUserByStripeCustomerId(invoice.customer);
  if (!user) {
    logger.warn('No user for customer on invoice', { customerId: invoice.customer });
    return { skipped: true, reason: 'User not found' };
  }

  // Track renewal analytics (new subscriptions are tracked via subscription.created)
  if (invoice.billing_reason === 'subscription_cycle') {
    await analyticsService.track({
      event: 'subscription_renewed',
      userId: user.id,
      properties: {
        invoice_id: invoice.id,
        subscription_id: invoice.subscription,
        amount_paid: invoice.amount_paid,
        currency: invoice.currency,
        stripe_event_id: event.id,
      },
    });
  }

  return { userId: user.id, action: 'payment_recorded', billingReason: invoice.billing_reason };
}

// ── Invoice Payment Failed ───────────────────────────────────────────────────

/**
 * Fired when a payment attempt fails. Stripe's dunning process handles
 * retries — we log the event but do NOT revoke access immediately.
 * Access is revoked only when subscription.updated fires with status=past_due
 * or subscription.deleted fires.
 */
async function handleInvoicePaymentFailed(event) {
  const invoice = event.data.object;

  logger.warn('Invoice payment failed', {
    invoiceId: invoice.id,
    subscriptionId: invoice.subscription,
    customerId: invoice.customer,
    attemptCount: invoice.attempt_count,
    nextAttempt: invoice.next_payment_attempt,
  });

  if (!invoice.subscription) {
    return { skipped: true, reason: 'Not a subscription invoice' };
  }

  const user = membershipService.getUserByStripeCustomerId(invoice.customer);
  if (!user) return { skipped: true, reason: 'User not found' };

  await analyticsService.track({
    event: 'subscription_payment_failed',
    userId: user.id,
    properties: {
      invoice_id: invoice.id,
      subscription_id: invoice.subscription,
      attempt_count: invoice.attempt_count,
      next_payment_attempt: invoice.next_payment_attempt,
      stripe_event_id: event.id,
    },
  });

  return { userId: user.id, action: 'payment_failure_logged' };
}

module.exports = {
  handleSubscriptionCreated,
  handleSubscriptionUpdated,
  handleSubscriptionDeleted,
  handleInvoicePaymentSucceeded,
  handleInvoicePaymentFailed,
};
