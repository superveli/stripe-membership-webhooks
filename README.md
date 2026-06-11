# TrailBlaze — Stripe Webhook Membership System

Webhook-driven membership lifecycle management for a subscription-based outdoor recreation platform. Stripe is the **single source of truth** for all membership state changes.

```
POST /webhooks/stripe
     │
     ├─ Verify signature (HMAC-SHA256)
     ├─ Check idempotency (SQLite event log)
     ├─ Dispatch to handler
     │    ├─ subscription.created  → upgrade to premium
     │    ├─ subscription.updated  → sync / handle renewals
     │    ├─ subscription.deleted  → revert to free
     │    ├─ invoice.payment_succeeded → record renewal
     │    └─ invoice.payment_failed    → log, preserve access
     ├─ Update membership DB
     ├─ Track analytics event (Segment)
     ├─ Sync email marketing (Mailchimp)
     └─ Return 200
```

---

## Quick start

### 1. Install dependencies

```bash
cd stripe-membership
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
# Edit .env with your Stripe keys
```

Required keys:
| Variable | Where to get it |
|---|---|
| `STRIPE_SECRET_KEY` | Stripe Dashboard → API keys |
| `STRIPE_WEBHOOK_SECRET` | `stripe listen --print-secret` (dev) or Dashboard → Webhooks (prod) |
| `STRIPE_PREMIUM_PRICE_ID` | Stripe Dashboard → Products |

### 3. Start the server

```bash
npm start
# or for development with auto-reload:
npm run dev
```

### 4. Forward Stripe events (development)

```bash
# Install Stripe CLI: https://stripe.com/docs/stripe-cli
stripe login
stripe listen --forward-to localhost:3000/webhooks/stripe
```

The CLI prints a webhook signing secret — paste it into `.env` as `STRIPE_WEBHOOK_SECRET`.

### 5. Open the dashboard

```
http://localhost:3000
```

---

## Architecture

### Event flow

```
Stripe Billing Event
    │
    ▼
POST /webhooks/stripe
    │
    ├── verifyStripeSignature()      middleware/webhookMiddleware.js
    │   └── stripe.webhooks.constructEvent()
    │       Rejects: missing sig, invalid HMAC, replayed events (>300s)
    │
    ├── isProcessed(eventId)         services/idempotencyService.js
    │   └── SQLite lookup — returns early if already processed
    │
    ├── markProcessing(eventId)
    │
    ├── EVENT_HANDLERS[event.type](event)   webhooks/webhookRouter.js
    │   │
    │   ├── customer.subscription.created
    │   │   └── membershipService.upgradeToPremium()
    │   │       ├── UPDATE users SET tier='premium'
    │   │       ├── INSERT/UPDATE subscriptions (mirror)
    │   │       ├── INSERT membership_history
    │   │       ├── analyticsService.track('subscription_created')
    │   │       └── marketingService.syncContact(tier='premium')
    │   │
    │   ├── customer.subscription.updated
    │   │   ├── IF status→active:      upgradeToPremium()
    │   │   ├── IF status→past_due:    revertToFree()
    │   │   ├── IF cancel_at_period_end changed: updateSnapshot()
    │   │   └── ELSE:                  updateSubscriptionSnapshot()
    │   │
    │   ├── customer.subscription.deleted
    │   │   └── membershipService.revertToFree()
    │   │       ├── UPDATE users SET tier='free'
    │   │       ├── INSERT membership_history (preserves premium_since)
    │   │       ├── analyticsService.track('subscription_canceled')
    │   │       └── marketingService.syncContact(tier='free')
    │   │
    │   ├── invoice.payment_succeeded
    │   │   └── analyticsService.track('subscription_renewed')  [renewals only]
    │   │
    │   └── invoice.payment_failed
    │       └── analyticsService.track('subscription_payment_failed')
    │           NOTE: access NOT revoked — Stripe dunning handles retries
    │
    ├── markDone(eventId, durationMs)
    └── return 200
```

### Database schema

```
users
  id, email, name, tier (free|premium)
  stripe_customer_id, stripe_subscription_id
  subscription_status, current_period_start, current_period_end
  cancel_at_period_end, premium_since

subscriptions              — Stripe subscription mirror (full detail)
  id (Stripe sub ID), user_id, status, price_id, product_id
  current_period_start/end, cancel_at_period_end, canceled_at

webhook_events             — idempotency + audit log
  event_id (Stripe evt ID), event_type, status, duration_ms

membership_history         — full audit trail
  user_id, from_tier, to_tier, reason, stripe_event_id, created_at

analytics_events           — outbound event log
  event_name, user_id, properties, status (sent|failed|queued)
```

---

## API

| Method | Path | Description |
|---|---|---|
| `POST` | `/webhooks/stripe` | Stripe webhook receiver |
| `GET`  | `/webhooks/stripe/health` | Endpoint health + handled events |
| `GET`  | `/api/stats` | Dashboard overview stats |
| `GET`  | `/api/users` | List users (`?tier=premium&search=...`) |
| `GET`  | `/api/users/:id` | User detail with history |
| `GET`  | `/api/webhook-events` | Event processing log |
| `GET`  | `/api/membership-history` | Tier change audit trail |
| `GET`  | `/api/analytics-events` | Outbound analytics log |
| `GET`  | `/api/subscriptions` | Subscription mirror |

---

## Testing

```bash
# Full test suite
npm test

# Webhook handler unit tests only
npm run test:webhooks

# With coverage report
npm test -- --coverage
```

Test coverage includes:
- `subscription.created` — upgrade, trial, incomplete skip, history dedup
- `subscription.updated` — reactivation, downgrade, cancellation scheduling
- `subscription.deleted` — downgrade, history preservation, already-free guard
- `invoice.payment_succeeded` — renewal tracking, non-sub invoice skip
- `invoice.payment_failed` — access preservation, analytics logging
- Idempotency — duplicate event processing
- HTTP endpoint — signature verification, duplicate detection, unhandled types

---

## Reliability design

| Concern | Solution |
|---|---|
| **Duplicate events** | `webhook_events` table with Stripe event ID as primary key |
| **Browser close before redirect** | Webhooks fire independently — no dependency on redirect |
| **Payment retry** | `subscription.updated` handles status changes; access only revoked on `deleted` |
| **Auto-renewal** | `invoice.payment_succeeded` tracks renewal; subscription dates synced |
| **External service failures** | Analytics and marketing calls wrapped in `Promise.allSettled` — non-fatal |
| **Webhook retry safety** | All handlers are idempotent; 5xx triggers Stripe retry |
| **Signature spoofing** | HMAC-SHA256 verification on every request; raw body required |
| **Replay attacks** | Stripe enforces 300s timestamp tolerance in `constructEvent` |

---

## Production checklist

- [ ] Set `STRIPE_WEBHOOK_SECRET` from Dashboard → Webhooks (not CLI secret)
- [ ] Register these events in the Stripe webhook configuration:
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `invoice.payment_succeeded`
  - `invoice.payment_failed`
- [ ] Set real `SEGMENT_WRITE_KEY` and `MAILCHIMP_API_KEY`
- [ ] Use PostgreSQL or MySQL for production (replace `better-sqlite3`)
- [ ] Add rate limiting to `/webhooks/stripe`
- [ ] Set up log rotation for `./logs/`
- [ ] Monitor `webhook_events` table for `status = 'failed'` rows

---

## Project structure

```
stripe-membership/
├── src/
│   ├── server.js                    — Express entry point
│   ├── models/
│   │   └── database.js              — SQLite schema + seeding
│   ├── middleware/
│   │   └── webhookMiddleware.js     — Stripe signature verification
│   ├── webhooks/
│   │   ├── webhookRouter.js         — Event dispatcher
│   │   ├── subscriptionHandlers.js  — Lifecycle handlers
│   │   ├── webhookHandlers.test.js  — Unit tests
│   │   └── webhookEndpoint.test.js  — Integration tests
│   ├── services/
│   │   ├── membershipService.js     — Tier transition logic
│   │   ├── idempotencyService.js    — Duplicate event prevention
│   │   ├── analyticsService.js      — Segment integration
│   │   └── marketingService.js      — Mailchimp integration
│   ├── routes/
│   │   └── apiRoutes.js             — REST API for dashboard
│   └── utils/
│       └── logger.js                — Winston structured logging
├── public/
│   ├── index.html                   — Admin dashboard
│   ├── css/dashboard.css
│   └── js/dashboard.js
├── .env.example
├── jest.config.json
└── README.md
```
