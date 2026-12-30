# Configuration

Keep account-specific values in Cloudflare secrets, GitHub Actions secrets, or
an untracked local `wrangler.toml`. The repository's
[`wrangler.example.toml`](../wrangler.example.toml) contains only placeholders
and non-sensitive defaults.

## Worker secrets

| Secret | Required | Purpose |
| --- | --- | --- |
| `CALLBACK_TOKEN` | yes | Authenticates Worker webhook and callback paths |
| `TELEGRAM_BOT_TOKEN` | for Telegram delivery | Telegram Bot API credential |
| `TELEGRAM_CHAT_ID` | for Telegram delivery | Destination chat |
| `STATE_SECRET` | yes | Salts HMAC-style KV keys used for deduplication |
| `INBOX_TOKEN` | for `/messages` | Bearer token for the short-lived protected inbox |
| `PUSHPLUS_TOKEN` | for cleanup | PushPlus user token |
| `PUSHPLUS_SECRET_KEY` | for cleanup | PushPlus Open API secret key |
| `SMSFORWARDER_WEBHOOK_SECRET` | for direct ingress | HMAC secret shared only with the SmsForwarder webhook channel |
| `HARDWARE_WEBHOOK_TOKEN` | for SIM gateway ingress | Random bearer/path token shared only with the hardware gateway |

Use independent random values for callback, inbox, and state secrets. Rotating
`STATE_SECRET` changes deduplication keys and may allow old messages to be
handled again.

## Hardware SIM gateway webhook

The hardware endpoint accepts the fixed POST JSON format used by common
ESP32/ML307 SMS gateways:

```json
{
  "sender": "10086",
  "message": "SMS body",
  "timestamp": "2026-08-28 12:00:00"
}
```

Configure the channel URL as
`https://your-worker.example.com/device/webhook/YOUR_HARDWARE_WEBHOOK_TOKEN`
and store the same random value as the Worker secret
`HARDWARE_WEBHOOK_TOKEN`. The endpoint also accepts a bearer header or a
`token` query parameter, but the path form works with gateways that only allow
a URL to be configured. Only POST requests with a valid token are accepted.

Put this standard `POST JSON` channel before the existing PushPlus channel.
Use broadcast mode when available so PushPlus remains an independent audit and
recovery copy. Both paths share the SMS fingerprint, interception leases,
Telegram retries, and deduplication, so one SMS is normally delivered to
Telegram only once.

## SmsForwarder direct webhook

The direct endpoint is `POST /smsforwarder/webhook`. It accepts JSON or form
payloads only after verifying SmsForwarder's HMAC-SHA256 `sign` over
`timestamp + "\\n" + secret`. Requests outside the allowed clock window fail
closed. The endpoint normalizes the SMS and then reuses the same filtering,
intercept, Telegram delivery, inbox, and KV deduplication path as PushPlus.

Recommended SmsForwarder JSON parameters:

```json
{
  "sourceId": "md5([from]+[org_content]+[receive_time:yyyyMMddHHmmss]+[device_mark])",
  "sender": "[from]",
  "sentAt": "[receive_time:yyyy/MM/dd HH:mm:ss]",
  "content": "[org_content]",
  "timestamp": "[timestamp]",
  "sign": "[sign]"
}
```

Set the channel method to `POST`, header `Content-Type: application/json`,
success keyword `success`, and the channel secret to the exact value stored as
`SMSFORWARDER_WEBHOOK_SECRET`. Put this channel before PushPlus and select
SmsForwarder's "stop after success" execution logic.

A generated `sourceId` and the server-side SMS fingerprint make phone retries
idempotent and suppress the later PushPlus copy when both routes carry the same
sender, receive time, and SMS content.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SMSFORWARDER_MAX_CLOCK_SKEW_SECONDS` | `3600` | Maximum accepted request age or device clock drift |
| `TELEGRAM_RETRY_ATTEMPTS` | `3` | Total bounded Telegram attempts; maximum 4 |
| `TELEGRAM_RETRY_DELAY_MS` | `500` | Initial exponential retry delay; maximum 5000 ms |
| `TELEGRAM_TIMEOUT_MS` | `8000` | Timeout per Telegram attempt; maximum 10000 ms |

The local webhook helper and GitHub Actions backfill also use
`PUSHPLUS_TOKEN` and `PUSHPLUS_SECRET_KEY` as process environment variables.
Those values are separate from secrets stored in a Worker deployment.

## Pages relay settings

| Setting | Required | Purpose |
| --- | --- | --- |
| `RELAY_TOKEN` | yes | Authenticates requests accepted by the relay |
| `WORKER_ORIGIN` | yes | Origin of the destination Worker |

Every deployment must configure `WORKER_ORIGIN` explicitly with the origin of
its destination Worker.

## Message filters

| Variable | Default | Purpose |
| --- | --- | --- |
| `MESSAGE_TITLE_KEYWORD` | empty | Accept only messages whose title contains this text |
| `MESSAGE_BODY_KEYWORD` | empty | Accept only messages whose normalized body contains this text |

Filters run after intercept rules. A filtered message receives a short-lived KV
marker so repeated callbacks do not cause repeated work.

## Intercept rules

Intercept rules can suppress Telegram delivery, store a message in the
protected inbox, or do both.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SMS_INTERCEPT_PRESETS` | empty | Comma-separated built-in preset IDs |
| `SMS_INTERCEPT_RULES` | empty | JSON object or array of custom rules |
| `TELECOM_SMS_SENDER` | `10001` | Verification-code sender for the telecom preset |
| `TELECOM_SUCCESS_SMS_SENDER` | `10000` | Success-receipt sender for the telecom preset |
| `TELECOM_CONFIRM_PRODUCT_KEYWORD` | empty | Optional product match for confirmation and success SMS |
| `TELECOM_CONFIRM_PLAN_ID` | empty | Optional plan ID match for confirmation and success SMS |

Custom example:

```json
[
  {
    "name": "bank-otp",
    "action": "silence-store",
    "senderIncludes": "95588",
    "textIncludesAll": ["验证码"]
  }
]
```

Supported match fields:

- `sender`, `senderIncludes`
- `titleIncludes`, `titleIncludesAll`, `titleIncludesAny`
- `textIncludes`, `textIncludesAll`, `textIncludesAny`, `textIncludesAnyGroups`
- `textExcludes`, `textExcludesAny`
- `bodyIncludes`, `bodyIncludesAll`, `bodyIncludesAny`
- `bodyExcludes`, `bodyExcludesAny`

Actions:

- `silence` suppresses Telegram delivery;
- `store` keeps the Telegram notification and writes the protected inbox;
- `silence-store` does both;
- `store: true` may be added to a rule independently of its action.

`SMS_INTERCEPT_PRESETS=telecom-claim-silent` stores and silences recognized
Beijing Telecom verification and success messages. It is disabled by default.

`guangdong-sso-auth` and `womail-login` are also available as built-in presets
for Guangdong SSO and WoMail/China Unicom verification messages. Static presets
remain active until the next deployment removes them, so workflow automation
should use a lease instead.

`hotline-12345-routine-silent` is a static-only (`leaseable: false`) preset that
silences routine Guangdong/Guangzhou 12345 acceptance, receipt, dispatch/split,
extension, progress, completion, and reply-ready notices without storing them,
while excluding OTP and rejection/amendment keywords (`验证码`, `不予受理`, `退回`,
`补正`, `缺少必要信息`). It is disabled by default.

## Workflow-scoped intercept leases

An authenticated workflow can activate a supported intercept preset for a
bounded period without changing repository variables or redeploying the
Worker:

```http
PUT /intercepts/leases/<preset>/<lease-id>
Authorization: Bearer <INBOX_TOKEN>
Content-Type: application/json

{"ttlSeconds":3600}
```

Release the same lease in an always-run cleanup step:

```http
DELETE /intercepts/leases/<preset>/<lease-id>
Authorization: Bearer <INBOX_TOKEN>
```

Supported presets are `telecom-claim-silent`, `guangdong-sso-auth`,
`womail-login`, and `login-code`. Lease
IDs may contain letters, numbers, dots, underscores, and hyphens. Each lease is
stored independently in a strongly consistent Durable Object, so activation is
visible before the acquire request returns.

One workflow cannot release another workflow's lease. TTL is clamped to two hours
and protects against cancelled workflows whose cleanup does not run. A preset
remains active while any of its leases exists.

A lease is the operator's explicit statement that the matching SMS is expected
within that window, so a leased `guangdong-sso-auth` matches on the SMS text
only (`验证码` plus one SSO marker).

The optional `GUANGDONG_SMS_SENDER` guard applies to the statically configured
preset, not to leases: gateway sender IDs change per carrier and a stale value
would otherwise let the OTP reach Telegram. Outside any lease the rule does not
apply, so other messages forward normally.

Lease writes accept only a bearer token; query-string authentication is not
accepted. Reading `/messages` keeps its existing authentication behavior.

### Held login codes

`login-code` serves a program that signs in for the owner and reads the code
itself. The lease names the words that identify the expected message:

```http
PUT /intercepts/leases/login-code/<lease-id>

{"ttlSeconds":120,"words":["Example Bank"]}
```

A verification-code SMS that contains one of the words goes to the protected
inbox and is held back from Telegram. Other messages are forwarded normally.
Releasing the lease with `{"codeRead":true}` drops the held message. Any other
release, or the end of the lease (at most five minutes), delivers it to
Telegram, so a code that was not read is never lost.

## Protected inbox

Stored entries live in the `FORWARDED_KV` namespace for six hours. Requests must
use the configured bearer token:

```bash
curl -H "Authorization: Bearer $INBOX_TOKEN" \
  'https://your-worker.example.com/messages?since=0&sender=10001'
```

The equivalent `/pushplus/messages` path is also accepted. Do not place the
token in query strings, logs, or repository variables.

## Missed-message recovery

The Worker can poll the PushPlus Open API every ten minutes for recent
messages. In the default `failed-only` mode it queries each candidate's final
PushPlus delivery status and recovers only messages explicitly marked failed.

The `unhandled` mode instead treats the Worker's KV marker as authoritative: a
matching history record that is old enough and has no local handled marker is
processed even when PushPlus reports the channel as delivered. This covers a
lost callback or a failure after PushPlus accepted delivery.

PushPlus may omit messages that never reached its service, so recovery remains
a best-effort backfill rather than a substitute for connectivity between the
SIM gateway and PushPlus. Recovered messages use the normal filters,
time-bounded intercept leases, Telegram delivery, and KV deduplication path.

Recovery is off by default and fails closed without an activation timestamp:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUSHPLUS_RECOVERY_ENABLED` | `false` | Enable the best-effort recovery job |
| `PUSHPLUS_RECOVERY_MODE` | `failed-only` | `failed-only` trusts upstream status; `unhandled` recovers any locally unhandled match |
| `PUSHPLUS_RECOVERY_NOT_BEFORE` | required when enabled | ISO-8601 timestamp; never consider an older record |
| `PUSHPLUS_RECOVERY_LOOKBACK_HOURS` | `48` | Maximum age of records considered; maximum 720 hours |
| `PUSHPLUS_RECOVERY_MIN_AGE_MINUTES` | `10` | Minimum message age before considering a record, which avoids racing realtime delivery |
| `PUSHPLUS_RECOVERY_PAGE_SIZE` | `50` | Records read per page; maximum 50 |
| `PUSHPLUS_RECOVERY_MAX_PAGES` | `2` | Maximum pages scanned per run; maximum 20 |
| `PUSHPLUS_RECOVERY_MAX_MESSAGES` | `20` | Maximum candidates processed per run; maximum 50 |
| `PUSHPLUS_RECOVERY_TITLE_KEYWORD` | message title filter | Limit recovery to matching titles |
| `PUSHPLUS_RECOVERY_ALERT_ENABLED` | `true` | Send a summary only when recovery forwards a message |

Set `PUSHPLUS_TOKEN`, `PUSHPLUS_SECRET_KEY`, `STATE_SECRET`, and the Telegram
delivery secrets before enabling recovery. Use a current timestamp with an
explicit timezone for `PUSHPLUS_RECOVERY_NOT_BEFORE`; this prevents the first
run from replaying older account history.

The default trigger runs at minutes 3, 13, 23, 33, 43, and 53. In
`failed-only` mode, status `0`/`1` messages remain pending, status `2` messages
are left to the realtime path, and only status `3` messages are recovered.

In `unhandled` mode, upstream status is not queried; the Worker rechecks KV in
the normal forwarding pipeline before delivery. Access keys are cached in memory
until shortly before expiry and are refreshed once on an Open API failure.

With alerts enabled, only a run that actually forwards at least one message
sends a Telegram summary. Set `PUSHPLUS_RECOVERY_ALERT_ENABLED=false` to keep
all recovery reporting in Worker logs. Filtered, intercepted, duplicate, empty,
and failed outcomes never produce a summary alert.

## PushPlus record cleanup

The example Wrangler configuration includes a daily Cron trigger, but cleanup
does nothing until explicitly enabled.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUSHPLUS_CLEANUP_ENABLED` | `false` | Enable scheduled deletion |
| `PUSHPLUS_CLEANUP_RETENTION_DAYS` | `90` | Minimum record age |
| `PUSHPLUS_CLEANUP_PAGE_SIZE` | `50` | Records read per page; maximum 50 |
| `PUSHPLUS_CLEANUP_MAX_PAGES` | `10` | Maximum pages scanned per run |
| `PUSHPLUS_CLEANUP_MAX_DELETES` | `20` | Maximum records deleted per run |
| `PUSHPLUS_CLEANUP_TITLE_KEYWORD` | message title filter | Limit cleanup to matching titles |
| `PUSHPLUS_CLEANUP_REQUIRE_FORWARDED` | `true` | Delete only records with a current deduplication marker |
| `PUSHPLUS_BASE_URL` | `https://www.pushplus.plus` | PushPlus API origin override |

PushPlus deletion is irreversible and affects all receivers of the deleted
message. Keep `PUSHPLUS_CLEANUP_REQUIRE_FORWARDED=true`, set a narrow title
keyword when the account contains unrelated messages, and test with cleanup
disabled before opting in.

Keep `{url}` in the custom webhook body so the Worker can derive the short code
used by cleanup. The deduplication marker TTL is longer than the default cleanup
retention window.


## Inbox read caching

Authenticated inbox reads share one raw KV snapshot for five seconds per Worker
isolate and binding. Token checks and sender/time/limit filters run on every
request.

Local inbox writes invalidate the snapshot before and after storage I/O, and
failed scans are evicted. External writes may appear after this five-second window
plus normal KV propagation; the cache never caches auth or delivery decisions.

SmsForwarder reuses one imported HMAC verification key for the current configured
secret. Secret changes replace it immediately; every webhook still verifies its
signature and timestamp. Failed imports are retryable.
