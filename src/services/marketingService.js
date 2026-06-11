/**
 * marketingService.js
 *
 * Synchronizes membership status with Mailchimp so email campaigns
 * and automation flows stay in sync with Stripe billing state.
 *
 * Responsibilities:
 *   - Upsert contact with membership tier merge fields
 *   - Apply/remove the 'premium-member' tag
 *   - Manage list segmentation for tier-specific campaigns
 */

const logger = require('../utils/logger');

// Lazy-load axios

// using httpClient


}

/**
 * Sync a contact's membership tier with Mailchimp.
 *
 * @param {Object} params
 * @param {string} params.email          — contact email address
 * @param {string} params.name           — display name
 * @param {string} params.tier           — 'free' | 'premium'
 * @param {string|null} params.subscriptionId
 */
async function syncContact({ email, name, tier, subscriptionId }) {
  const apiKey = process.env.MAILCHIMP_API_KEY;
  const server = process.env.MAILCHIMP_SERVER_PREFIX || 'us1';
  const audienceId = process.env.MAILCHIMP_AUDIENCE_ID;
  const premiumTag = process.env.MAILCHIMP_PREMIUM_TAG || 'premium-member';

  if (!apiKey || apiKey.startsWith('your_')) {
    logger.info('Marketing sync (demo mode)', { email, tier, subscriptionId });
    return { success: true, demo: true };
  }

  const baseUrl = `https://${server}.api.mailchimp.com/3.0`;
  const auth = { username: 'anystring', password: apiKey };

  // Mailchimp uses MD5 of lowercase email as subscriber hash
  const crypto = require('crypto');
  const subscriberHash = crypto.createHash('md5').update(email.toLowerCase()).digest('hex');

  const [firstName, ...lastParts] = (name || '').split(' ');
  const lastName = lastParts.join(' ');

  try {
    // ── 1. Upsert contact (PUT is idempotent) ─────────────────
    await require('../utils/httpClient').put(
      `${baseUrl}/lists/${audienceId}/members/${subscriberHash}`,
      {
        email_address: email,
        status_if_new: 'subscribed',
        merge_fields: {
          FNAME: firstName || '',
          LNAME: lastName || '',
          TIER: tier.toUpperCase(),
          STRIPE_SUB: subscriptionId || '',
        },
      },
      { auth, timeout: 8000 }
    );

    // ── 2. Apply/remove premium tag ───────────────────────────
    await require('../utils/httpClient').post(
      `${baseUrl}/lists/${audienceId}/members/${subscriberHash}/tags`,
      {
        tags: [
          { name: premiumTag, status: tier === 'premium' ? 'active' : 'inactive' },
        ],
      },
      { auth, timeout: 8000 }
    );

    logger.info('Marketing contact synced', { email, tier });
    return { success: true };

  } catch (err) {
    const detail = err.response?.data?.detail || err.message;
    logger.warn('Mailchimp sync failed', { email, tier, error: detail });
    // Non-fatal — webhook processing continues
    return { success: false, error: detail };
  }
}

module.exports = { syncContact };
