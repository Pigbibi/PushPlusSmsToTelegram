# Deployment and operations

## Manual deployment

Install dependencies and validate the checkout:

```bash
npm ci
npm test
npm run lint
```

Create a KV namespace, copy `wrangler.example.toml` to the ignored
`wrangler.toml`, insert the namespace ID, set Worker secrets, and deploy:

```bash
npx wrangler deploy
```

Verify `/health` before configuring PushPlus. Then send a test message that does
not contain a real one-time code.

## GitHub Actions deployment

GitHub deployment is split by permission and side effect:

- `deploy.yml` builds, tests, dry-runs, and optionally publishes the Worker.
  It never changes Worker runtime secrets.
- `cloudflare-pages-deploy.yml` validates and optionally publishes the Pages
  relay. It never creates a project or changes Pages runtime configuration.
- `configure-worker-runtime.yml` explicitly updates Worker secrets.
- `configure-pages-runtime.yml` explicitly updates `RELAY_TOKEN` and the
  protected Worker origin in Pages.
- `configure-pushplus-webhook.yml` explicitly changes the PushPlus webhook.

Both deployment workflows (`deploy.yml` and `cloudflare-pages-deploy.yml`) use
the protected `web-production` GitHub Environment. Provision `web-production`
with:

- Secrets: `CLOUDFLARE_ACCOUNT_ID`, a single-account, repo-scoped
  `CLOUDFLARE_API_TOKEN` limited to the Worker and Pages permissions required
  by this repository, and `FORWARDED_KV_NAMESPACE_ID` (stored as a secret so
  `deploy.yml` can render `wrangler.local.toml` directly from tracked
  `wrangler.example.toml` without maintaining an opaque JSON config secret).
- Variables: `CLOUDFLARE_WORKER_URL` (and optional `CLOUDFLARE_WORKER_NAME`),
  `CLOUDFLARE_PAGES_PROJECT`, `CLOUDFLARE_PAGES_URL`, plus the non-sensitive
  filter, retry, recovery, and cleanup variables.

The explicit runtime-configuration workflows (`configure-worker-runtime.yml`,
`configure-pages-runtime.yml`, and `configure-pushplus-webhook.yml`) continue
to use the separate `worker-production` and `pages-production` GitHub
Environments.

Application credentials remain GitHub Secrets, and `PUSHPLUS_WEBHOOK_BASE_URL`
stays a protected variable in `pages-production`. The Pages relay fails closed
until `WORKER_ORIGIN` has been applied by `configure-pages-runtime.yml`.

Both deployment workflows default to dry-run. A production run performs a
Cloudflare readback and HTTP verification before it succeeds.

Set `PUSHPLUS_WEBHOOK_BASE_URL` to an HTTPS relay base path. The webhook
configuration workflow appends the secret `RELAY_TOKEN` at runtime, so the
variable must not contain a token, query string, or message data.

The scheduled `delivery-monitor.yml` workflow runs an hourly quiet probe. It
checks the Worker health endpoint, sends a filtered request through the VPS
relay, confirms a default-channel PushPlus message reaches final status 2, and
asks the Worker to call Telegram `getChat` without posting a message.

Telegram credentials remain only in the Worker; the monitor authenticates with
the existing inbox bearer token. The monitor title and body do not match
production SMS filters, so successful runs create no Telegram notification. A
failed run remains visible in GitHub Actions.

## PushPlus webhook helper

`npm run configure:pushplus` creates or updates a PushPlus custom webhook. By
default it also sets that webhook as the user's default channel.

Set:

```bash
PUSHPLUS_SET_USER_DEFAULT=false
```

when senders select a channel explicitly and the user's existing default must
remain unchanged. Review the PushPlus account after running the helper.

## Callback mode

The Worker accepts a PushPlus delivery callback at:

```text
/pushplus/callback/YOUR_CALLBACK_TOKEN
```

A callback contains a short code and delivery status rather than the complete
SMS body. The Worker fetches the corresponding short-message page before
filtering and delivery. Prefer the custom webhook path when the full
`{content}` can be sent directly.

## Direct SmsForwarder fallback architecture

For SmsForwarder 3.2.0 or newer, configure the signed direct Worker webhook as
the first sender and PushPlus as the second sender with "stop after success".
Set three request retries on the phone.

This removes PushPlus from the normal critical path while preserving it as an
independently routed fallback through the VPS. The Worker still applies
workflow-scoped intercept leases to both paths, so unrelated SMS reach Telegram.

## Manual backfill

`.github/workflows/forward.yml` reads recent PushPlus messages and forwards
messages not present in the `state` branch. It runs only through
`workflow_dispatch`.

The workflow's dry-run option does not send Telegram messages, but it still
updates matching-message state. Use it to inspect selection, not to preserve an
untouched backfill queue.

Local backfill:

```bash
PUSHPLUS_TOKEN='replace-me' \
PUSHPLUS_SECRET_KEY='replace-me' \
TELEGRAM_BOT_TOKEN='replace-me' \
TELEGRAM_CHAT_ID='replace-me' \
STATE_SECRET='local-test-secret' \
DRY_RUN=true \
npm run forward
```

Review output before setting `DRY_RUN=false`.

## Best-effort scheduled recovery

Keep realtime webhook delivery as the primary path. Enable recovery only after
the Worker has valid PushPlus, Telegram, state, and KV configuration.

1. Deploy with `PUSHPLUS_RECOVERY_ENABLED=false`.
2. Set `PUSHPLUS_RECOVERY_NOT_BEFORE` to the current ISO-8601 timestamp with a
   timezone.
3. Set a narrow `PUSHPLUS_RECOVERY_TITLE_KEYWORD` when the PushPlus account
   contains unrelated messages.
4. Keep `PUSHPLUS_RECOVERY_MODE=failed-only` for conservative recovery, or set
   it to `unhandled` when local KV state should be authoritative even if
   PushPlus reports delivery success.
5. Set `PUSHPLUS_RECOVERY_ENABLED=true` and deploy again.
6. Check Worker logs for the `pushplus_recovery` event after the next scheduled
   trigger.

The log reports scanned candidates and separate forwarded, intercepted,
filtered, duplicate, empty, upstream-delivered, upstream-pending, and failed
counts. Disable recovery first when investigating unexpected selection or
duplicate delivery; existing realtime webhooks continue to work.

Set `PUSHPLUS_RECOVERY_ALERT_ENABLED=false` when operators prefer log-only
recovery reporting. Do not use this job as the primary delivery path: PushPlus
can omit connection-timeout failures from the Open API message list.

The production diagnostic uses the bearer-protected
`POST /diagnostics/handled` endpoint to verify a specific synthetic message's
KV marker after PushPlus reports a realtime webhook failure. The endpoint
accepts only `{ "sourceId": "..." }`, returns only a boolean handled state,
and never exposes the stored value or message content.

## Health and troubleshooting

Worker and relay health endpoints return a small JSON response:

```text
GET /health
```

When delivery fails, check in this order:

1. the PushPlus webhook URL and response status;
2. relay `WORKER_ORIGIN` and `RELAY_TOKEN`, when a relay is used;
3. Worker `CALLBACK_TOKEN` and KV binding;
4. title/body filters and intercept rules;
5. Telegram bot token, destination chat, and bot membership;
6. Cloudflare Worker logs with SMS content redacted.

A healthy relay only proves the relay process is reachable. It does not verify
the Worker origin, PushPlus credentials, Telegram delivery, or KV access.

Workflow consumers that need to hide OTP notifications temporarily should
acquire an intercept lease immediately before the SMS-producing step and
release it with an `always()` cleanup step.

Use a unique lease ID derived from the workflow run ID and attempt. Do not leave
the equivalent preset in `SMS_INTERCEPT_PRESETS` or `SMS_INTERCEPT_RULES`,
because static rules continue silencing messages after the workflow finishes.

## Data handling

Forwarding requires the `INTERCEPT_LEASES` Durable Object binding and its
SQLite-backed `InterceptLeaseCoordinator` class. Delivery uses an object named
`sms-delivery`. Keep the binding and migration from `wrangler.example.toml` in
your deployment configuration; a KV-only deployment cannot forward messages.

The coordinator transactionally claims all salted message/fingerprint keys
before sending. It stores only state, confirmed chunk counts, and completion
expiry metadata, never SMS text, tokens, chat IDs or provider error messages.

Completed records suppress resending even when the subsequent KV mirror write
fails. Completed claims have the same 180-day logical deduplication period;
expired rows are replaced on reuse, not swept by a new automatic cleanup job.

A timeout, malformed response, interrupted object, partial multipart send or
failed receipt write retains a no-resend reservation. These outcomes require
manual reconciliation against the Telegram destination before any separately
authorized reset/replay.

Do not clear the object or rotate `STATE_SECRET` as a retry workaround. Unknown
records do not expire automatically; assess storage retention separately without
erasing unresolved evidence. Only explicit negative Telegram responses retry
within the bounded policy; this does not promise end-to-end exactly-once
delivery.

Normal forwarding stores salted deduplication keys rather than SMS bodies.
Rules with storage enabled put selected bodies in KV for six hours. Cloudflare,
PushPlus, Telegram, and GitHub Actions may still process request or log metadata
according to their own services.

Avoid logging request bodies. Rotate every affected credential if a message,
token, chat ID, or real endpoint is exposed publicly.

Private workflow state uses `PRIVATE_STATE_BUCKET` and the object
`gs://<bucket>/PushPlusSmsToTelegram/forwarded.json`. Configure
`GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT` as repository variables
for an existing identity with access to the existing private bucket.

No new identity, IAM binding, repository variable, or bucket is created
automatically. Before enabling, seed the object from the prior deduplication
state; only a verified first run may start with `{"forwarded":[]}`.

Missing objects, invalid state, and failed reads stop forwarding. Writes use the
restored object generation to reject concurrent changes. Do not give this state
a 30-day expiration: forgetting IDs permits duplicate SMS forwarding.

No runtime state is committed to the public `state` branch. Successful
runs record only the last success time in the public job summary. Old public history
is unchanged.
