# Amul Stock Checker Service

A Node.js service that checks Amul catalog availability once per minute, stores products and subscriptions in SQLite, and sends WhatsApp alerts through Evolution API.

## How it works

1. A user submits an Amul product URL, delivery pincode, phone number, and email.
2. The service confirms that Amul delivers to the pincode and lists the product, then stores its name, image, categories and the subscription in SQLite. If Amul is unreachable, it accepts the subscription and fills these in at the next check.
3. The pincode is resolved to its Amul substore and persisted with the product.
4. Every minute, active products are grouped by substore.
5. The service downloads the Amul catalog once for each active substore. It covers the five default categories plus those of tracked products, paging when there are more than 100 items. A tracked product missing from the catalog is looked up directly.
6. Every tracked product in that substore is matched by Amul product ID or URL alias.
7. Availability is calculated from Amul's `available`, inventory quantity, low-stock threshold, and allow-out-of-stock fields.
8. When a product is purchasable, all active subscribers receive a WhatsApp alert and their subscriptions become `expired`.

This means 100 tracked products in one substore use one catalog request per minute, not 100 product-page requests. Sessions are reused in memory. They survive 429, 5xx and network errors, and a 429 pauses the substore for its `Retry-After`. Product IDs, substore aliases, metadata, last stock state, inventory, and subscriptions remain in SQLite across restarts.

## WhatsApp delivery

Point `NOTIFICATION_API_URL` directly at the Evolution sendText endpoint on the same instance as verification. A retrying proxy can multiply failed attempts. The sender accepts HTTP 201 with a message ID, rejects redirects, and times out after 12 seconds. Acceptance by the gateway is distinct from a device delivery receipt. An ambiguous network timeout can still result in a duplicate if the gateway sent the message before the response was lost.

Each stock alert reserves its next attempt in SQLite before sending. After a failure it remains active. Subsequent attempts wait at least 2, 5, 15, 60, then 360 minutes and require a current in-stock result. Deleting or reactivating clears the wait. Confirmation messages are one-shot. Monitor `amul_stock_checker_stock_alerts_retrying` and the stock_notification error counter. Inspect outstanding retries without exposing contact details:

```sql
SELECT id, delivery_attempts, datetime(retry_after, 'unixepoch') AS eligible_utc
FROM subscriptions WHERE status='active' AND delivery_attempts > 0;
```

Before a gateway upgrade, run `scripts/checkGatewayRouting.sh IMAGE` on the Docker host with the candidate image already pulled. It checks synthetic primary, linked and hosted device mappings offline. Evolution 2.3.5 with Baileys rc.5 failed the hosted case. Version 2.3.8 with rc.9 passed. Pin the tested image digest in Compose and confirm the instance reconnects after rollout.

## Catalog history

Each scheduled fetch also records all identifiable items returned for the active substore, including products without their own subscribers. The catalog covers protein, chocolates, organic, ghee and milk, plus the categories of tracked products. Monitoring pauses when a substore has no active subscriptions. This adds no shop requests or subscriber information to the history.

- `catalog_polls` records one attempt per substore with Unix time in seconds. Zero returned items indicates a failed or empty fetch. Compare returned, recorded and reported totals to check coverage.
- `catalog_items` keeps the latest product labels, keyed by Amul ID with SKU and alias fallbacks.
- `inventory_ranges` groups consecutive observations of the same raw inventory quantity and purchase availability. Join first_poll and last_poll to catalog_polls for times and substore. New UTC days start fresh ranges. Missing products, failed polls, skipped clock minutes or more than 90 seconds between observations break continuity. Count only previous_available = 0 and available = 1 as observed restocks. A gap or unknown state cannot confirm a transition.

Run `sqlite3 -readonly -header -column data/stock-checker.db < scripts/catalogHistory.sql` for coverage and event counts. The daily SQLite backup includes this history. `amul_stock_checker_tracked_products_missing_total` counts tracked products absent from a catalog. `listed="no"` means no alert was possible. Check the catalog_history error counter and catalog_items_skipped logs if coverage drops.

## Pincode check

`GET /pincodes/411001` returns `{"served": true, "valid": true}`. `served` comes from Amul's own delivery list. `valid` is false when Amul does not serve the pincode and it is not in `src/indiaPostPincodes.txt`, which usually means a typo. That file holds the India Post directory's unique pincodes, taken from the MIT-licensed `india-pincode` 2.5.9 package. It misses a few real pincodes, so it only words the message and never blocks a pincode Amul serves. The endpoint returns 503 when Amul cannot be reached, so an outage is never reported as an unserved pincode.

## Backups

`scripts/backupDatabase.sh` finds the running container's database, writes a verified copy to `/srv/amul-backups/daily` and keeps 14 days. Install it on the Docker host as `/etc/cron.daily/amul-stock-backup`. The copies are on the same disk as the service, so they do not protect against losing the host.

## Requirements

- Node.js 22 or newer
- pnpm
- `curl`
- SQLite build requirements for `better-sqlite3`

Chrome and Puppeteer are not required.

## Setup

```bash
pnpm install
cp .env.example .env
pnpm start
```

Required environment variables:

```env
NOTIFICATION_API_URL=https://your-evolution-host/message/sendText/bot
NOTIFICATION_API_KEY=your-notification-key
WHATSAPP_VERIFICATION_URL=https://your-evolution-host/chat/whatsappNumbers/bot
API_KEY=your-api-bearer-token
PORT=3000
```

Optional PostHog variables:

```env
POSTHOG_API_KEY=
POSTHOG_HOST=https://app.posthog.com
```

SQLite is stored at `data/stock-checker.db`. Docker Compose mounts that directory so data survives container replacement.

## API

All endpoints except `/health` require `Authorization: Bearer <API_KEY>`.

### Create or reactivate an alert

```bash
curl -X POST http://localhost:3000/checks \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "productUrl": "https://shop.amul.com/en/product/example-product",
    "deliveryPincode": "560034",
    "phoneNumber": "+919999999999",
    "email": "user@example.com"
  }'
```

All alerts are checked every minute. `intervalMinutes` from older clients is accepted but ignored.

New and reactivated alerts require a verified WhatsApp number. Verification uses
`WHATSAPP_VERIFICATION_URL` with `NOTIFICATION_API_KEY` before saving anything.
Unregistered numbers return HTTP 400; unavailable verification returns HTTP 503
with `Retry-After: 30`. Numbers are stored with a leading `+` and country code.

### List alerts

```bash
curl "http://localhost:3000/subscriptions?email=user@example.com" \
  -H "Authorization: Bearer $API_KEY"
```

### Remove an alert

```bash
curl -X DELETE http://localhost:3000/checks/42 \
  -H "Authorization: Bearer $API_KEY"
```

### Health

```bash
curl http://localhost:3000/health
```

## Tests

```bash
pnpm test
pnpm test:live 560034
```

The unit and integration suite verifies availability rules, product matching, SQLite state, and one catalog fetch per substore. The live smoke test opens a real Amul session, resolves the pincode, and downloads that substore's catalog.

## Docker

```bash
docker compose up --build -d
```

The image contains `curl` and builds the native SQLite binding. It does not install Chromium.
