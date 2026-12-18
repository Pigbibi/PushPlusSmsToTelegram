import {
  CALLBACK_TOKEN_PATHS,
  HARDWARE_TOKEN_PATHS,
  adaptHardwarePayload,
  adaptPushPlusCallbackPayload,
  adaptPushPlusWebhookPayload,
  adaptSmsForwarderPayload,
  authorizeSmsForwarderPayload,
  parseWebhookPayload,
  requestToken,
  tokensEqual,
} from './src/ingress.js';
import {
  InterceptLeaseCoordinator,
  authorizeInterceptLeaseRequest,
  inboxToken,
  jsonResponse,
  processInterceptLease,
} from './src/intercept-lease.js';
import {
  alreadyForwarded,
  dedupeKey,
  forwardMessage,
  inboxMessages,
  requireEnv,
} from './src/message-pipeline.js';
import {
  isTruthy,
  parsePushPlusUpdateTime,
} from './src/pipeline.js';
import { createPushPlusClient } from './src/pushplus-client.js';
import {
  DEFAULT_TELEGRAM_TIMEOUT_MS,
  numberSetting as numberEnv,
  sendTelegram,
} from './src/telegram.js';
import { buildRecoveryAlertText } from './src/telegram-formatter.js';

export { InterceptLeaseCoordinator };

const DEFAULT_CLEANUP_RETENTION_DAYS = 90;
const DEFAULT_CLEANUP_PAGE_SIZE = 50;
const DEFAULT_CLEANUP_MAX_PAGES = 10;
const DEFAULT_CLEANUP_MAX_DELETES = 20;
const DEFAULT_RECOVERY_LOOKBACK_HOURS = 48;
const DEFAULT_RECOVERY_MIN_AGE_MINUTES = 10;
const DEFAULT_RECOVERY_PAGE_SIZE = 50;
const DEFAULT_RECOVERY_MAX_PAGES = 2;
const DEFAULT_RECOVERY_MAX_MESSAGES = 20;
const RECOVERY_CRON = '3,13,23,33,43,53 * * * *';
const CLEANUP_CRON = '17 3 * * *';

const pushPlus = createPushPlusClient();
const {
  deletePushPlusMessage,
  fetchPushPlusDetail,
  getPushPlusMessageResult,
  listPushPlusMessages,
  withPushPlusAccessKey,
} = pushPlus;

function pushPlusSuccessResponse() {
  return new Response('{"code": 200, "msg": "success"}', {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization',
    },
  });
}

function forwardPushPlusMessage(env, message) {
  return forwardMessage(env, message, { fetchPushPlusDetail });
}

async function cleanupPushPlusMessages(env) {
  if (!isTruthy(env.PUSHPLUS_CLEANUP_ENABLED)) {
    return { enabled: false, scanned: 0, candidates: 0, deleted: 0, failed: 0 };
  }

  const retentionDays = numberEnv(env, 'PUSHPLUS_CLEANUP_RETENTION_DAYS', DEFAULT_CLEANUP_RETENTION_DAYS, { min: 1, max: 3650 });
  const pageSize = numberEnv(env, 'PUSHPLUS_CLEANUP_PAGE_SIZE', DEFAULT_CLEANUP_PAGE_SIZE, { min: 1, max: 50 });
  const maxPages = numberEnv(env, 'PUSHPLUS_CLEANUP_MAX_PAGES', DEFAULT_CLEANUP_MAX_PAGES, { min: 1, max: 100 });
  const maxDeletes = numberEnv(env, 'PUSHPLUS_CLEANUP_MAX_DELETES', DEFAULT_CLEANUP_MAX_DELETES, { min: 1, max: 50 });
  const requireForwarded = env.PUSHPLUS_CLEANUP_REQUIRE_FORWARDED === undefined
    ? true
    : isTruthy(env.PUSHPLUS_CLEANUP_REQUIRE_FORWARDED);
  const titleKeyword = env.PUSHPLUS_CLEANUP_TITLE_KEYWORD || env.MESSAGE_TITLE_KEYWORD || '';
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const candidates = [];
  let scanned = 0;

  for (let current = 1; current <= maxPages && candidates.length < maxDeletes; current += 1) {
    const { items, pages } = await withPushPlusAccessKey(
      env,
      accessKey => listPushPlusMessages(env, accessKey, current, pageSize),
    );
    if (!items.length) break;
    scanned += items.length;

    for (const item of items) {
      if (candidates.length >= maxDeletes) break;
      const shortCode = item?.shortCode || '';
      if (!shortCode) continue;
      if (titleKeyword && !String(item.title || '').includes(titleKeyword)) continue;
      const updatedAt = parsePushPlusUpdateTime(item.updateTime);
      if (!updatedAt || updatedAt >= cutoff) continue;
      if (requireForwarded && !await alreadyForwarded(shortCode, env)) continue;
      candidates.push({
        shortCode,
        title: item.title || '',
        updateTime: item.updateTime || '',
      });
    }

    if (pages && current >= pages) break;
  }

  let deleted = 0;
  let failed = 0;
  for (const item of candidates) {
    try {
      await withPushPlusAccessKey(
        env,
        accessKey => deletePushPlusMessage(env, accessKey, item.shortCode),
      );
      deleted += 1;
    } catch (err) {
      failed += 1;
      console.error(`PushPlus cleanup delete failed: ${err.message}`);
    }
  }

  return { enabled: true, scanned, candidates: candidates.length, deleted, failed };
}

async function recoverPushPlusMessages(env) {
  if (!isTruthy(env.PUSHPLUS_RECOVERY_ENABLED)) {
    return {
      enabled: false,
      scanned: 0,
      candidates: 0,
      processed: 0,
      forwarded: 0,
      intercepted: 0,
      filtered: 0,
      duplicates: 0,
      empty: 0,
      upstreamDelivered: 0,
      upstreamPending: 0,
      failed: 0,
    };
  }

  const notBefore = Date.parse(String(env.PUSHPLUS_RECOVERY_NOT_BEFORE || ''));
  if (!Number.isFinite(notBefore)) {
    console.warn('PushPlus recovery skipped: missing or invalid PUSHPLUS_RECOVERY_NOT_BEFORE');
    return {
      enabled: true,
      skipped: 'invalid_activation_baseline',
      scanned: 0,
      candidates: 0,
      processed: 0,
      forwarded: 0,
      intercepted: 0,
      filtered: 0,
      duplicates: 0,
      empty: 0,
      upstreamDelivered: 0,
      upstreamPending: 0,
      failed: 0,
    };
  }

  const recoveryMode = String(env.PUSHPLUS_RECOVERY_MODE || 'failed-only').trim().toLowerCase();
  if (!['failed-only', 'unhandled'].includes(recoveryMode)) {
    throw new Error(`Invalid PUSHPLUS_RECOVERY_MODE: ${recoveryMode}`);
  }

  const lookbackHours = numberEnv(
    env,
    'PUSHPLUS_RECOVERY_LOOKBACK_HOURS',
    DEFAULT_RECOVERY_LOOKBACK_HOURS,
    { min: 1, max: 24 * 30 },
  );
  const minAgeMinutes = numberEnv(
    env,
    'PUSHPLUS_RECOVERY_MIN_AGE_MINUTES',
    DEFAULT_RECOVERY_MIN_AGE_MINUTES,
    { min: 0, max: 24 * 60 },
  );
  const pageSize = numberEnv(
    env,
    'PUSHPLUS_RECOVERY_PAGE_SIZE',
    DEFAULT_RECOVERY_PAGE_SIZE,
    { min: 1, max: 50 },
  );
  const maxPages = numberEnv(
    env,
    'PUSHPLUS_RECOVERY_MAX_PAGES',
    DEFAULT_RECOVERY_MAX_PAGES,
    { min: 1, max: 20 },
  );
  const maxMessages = numberEnv(
    env,
    'PUSHPLUS_RECOVERY_MAX_MESSAGES',
    DEFAULT_RECOVERY_MAX_MESSAGES,
    { min: 1, max: 50 },
  );
  const titleKeyword = env.PUSHPLUS_RECOVERY_TITLE_KEYWORD || env.MESSAGE_TITLE_KEYWORD || '';
  const now = Date.now();
  const oldestAllowed = Math.max(notBefore, now - lookbackHours * 60 * 60 * 1000);
  const newestAllowed = now - minAgeMinutes * 60 * 1000;
  const candidates = [];
  const seen = new Set();
  let scanned = 0;

  for (let current = 1; current <= maxPages; current += 1) {
    const { items, pages } = await withPushPlusAccessKey(
      env,
      accessKey => listPushPlusMessages(env, accessKey, current, pageSize),
    );
    if (!items.length) break;
    scanned += items.length;

    for (const item of items) {
      const shortCode = item?.shortCode || '';
      if (!shortCode || seen.has(shortCode)) continue;
      seen.add(shortCode);
      if (titleKeyword && !String(item.title || '').includes(titleKeyword)) continue;
      const updatedAt = parsePushPlusUpdateTime(item.updateTime);
      if (!updatedAt || updatedAt < oldestAllowed || updatedAt > newestAllowed) continue;
      if (await alreadyForwarded(shortCode, env)) continue;
      candidates.push({
        shortCode,
        title: item.title || '',
        updatedAt,
      });
    }

    if (pages && current >= pages) break;
  }

  candidates.sort((a, b) => a.updatedAt - b.updatedAt);
  const counts = {
    forwarded: 0,
    intercepted: 0,
    filtered: 0,
    duplicates: 0,
    empty: 0,
    upstreamDelivered: 0,
    upstreamPending: 0,
    failed: 0,
  };
  for (const item of candidates.slice(0, maxMessages)) {
    try {
      if (recoveryMode === 'failed-only') {
        const delivery = await withPushPlusAccessKey(
          env,
          accessKey => getPushPlusMessageResult(env, accessKey, item.shortCode),
        );
        if (delivery.status === 2) {
          counts.upstreamDelivered += 1;
          continue;
        }
        if (delivery.status !== 3) {
          counts.upstreamPending += 1;
          continue;
        }
      }
      const outcome = await forwardPushPlusMessage(env, item);
      if (!Object.hasOwn(counts, outcome)) throw new Error(`Unexpected forwarding outcome: ${outcome}`);
      counts[outcome] += 1;
    } catch (err) {
      counts.failed += 1;
      console.error(`PushPlus recovery failed: ${err.message}`);
    }
  }

  const processed = counts.forwarded + counts.intercepted + counts.filtered;
  const alertEnabled = env.PUSHPLUS_RECOVERY_ALERT_ENABLED === undefined
    ? true
    : isTruthy(env.PUSHPLUS_RECOVERY_ALERT_ENABLED);
  if (alertEnabled && counts.forwarded > 0) {
    try {
      await sendTelegram({
        env,
        text: buildRecoveryAlertText({
          forwarded: counts.forwarded,
          processed,
          failed: counts.failed,
        }),
      });
    } catch (err) {
      console.error(`PushPlus recovery alert failed: ${err.message}`);
    }
  }

  return {
    enabled: true,
    mode: recoveryMode,
    scanned,
    candidates: candidates.length,
    processed,
    ...counts,
  };
}

function authorizeInboxRequest(request, env, url) {
  const expected = inboxToken(env);
  if (!expected) return false;
  return requestToken(request, url, []) === expected;
}

async function processMessages(request, env, url) {
  requireEnv(env, 'STATE_SECRET');
  if (!env.FORWARDED_KV) throw new Error('Missing KV binding: FORWARDED_KV');
  if (!authorizeInboxRequest(request, env, url)) {
    return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
  }

  const since = Number(url.searchParams.get('since') || 0);
  const sender = url.searchParams.get('sender') || '';
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 30), 100));
  const messages = [];
  for (const msg of await inboxMessages(env.FORWARDED_KV)) {
    if (since && Number(msg.receivedAt || 0) < since) continue;
    if (sender && !String(msg.sender || msg.text || '').includes(sender)) continue;
    messages.push(msg);
  }
  messages.sort((a, b) => Number(b.receivedAt || 0) - Number(a.receivedAt || 0));
  return jsonResponse({ messages: messages.slice(0, limit) });
}

async function processHandledDiagnostic(request, env) {
  requireEnv(env, 'STATE_SECRET');
  if (!env.FORWARDED_KV) throw new Error('Missing KV binding: FORWARDED_KV');
  if (!authorizeInterceptLeaseRequest(request, env)) {
    return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ code: 405, msg: 'method not allowed' }, 405);
  }
  const body = await request.json().catch(() => ({}));
  const sourceId = body?.sourceId;
  if (typeof sourceId !== 'string' || !sourceId || sourceId.length > 256) {
    return jsonResponse({ code: 400, msg: 'invalid sourceId' }, 400);
  }
  const handled = Boolean(await env.FORWARDED_KV.get(await dedupeKey(sourceId, env)));
  return jsonResponse({ code: 200, handled });
}

async function processTelegramDiagnostic(request, env) {
  if (!authorizeInterceptLeaseRequest(request, env)) {
    return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ code: 405, msg: 'method not allowed' }, 405);
  }
  requireEnv(env, 'TELEGRAM_BOT_TOKEN');
  requireEnv(env, 'TELEGRAM_CHAT_ID');
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(env.TELEGRAM_CHAT_ID)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(DEFAULT_TELEGRAM_TIMEOUT_MS) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok !== true) {
    throw new Error(`Telegram destination check failed: ${data.description || response.status}`);
  }
  return jsonResponse({ code: 200, reachable: true });
}

async function processSmsForwarderWebhook(request, env) {
  if (request.method !== 'POST') {
    return jsonResponse({ code: 405, msg: 'method not allowed' }, 405);
  }
  const payload = await parseWebhookPayload(request);
  if (!await authorizeSmsForwarderPayload(payload, env)) {
    return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
  }
  const adapted = adaptSmsForwarderPayload(payload);
  if (adapted.error) {
    return jsonResponse({ code: 400, msg: adapted.error }, 400);
  }
  await forwardPushPlusMessage(env, adapted.message);
  return pushPlusSuccessResponse();
}

async function processHardwareWebhook(request, env, url) {
  if (request.method !== 'POST') {
    return jsonResponse({ code: 405, msg: 'method not allowed' }, 405);
  }
  const secret = String(env.HARDWARE_WEBHOOK_TOKEN || '');
  if (!secret) throw new Error('Missing env: HARDWARE_WEBHOOK_TOKEN');
  if (!await tokensEqual(requestToken(request, url, HARDWARE_TOKEN_PATHS), secret)) {
    return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
  }

  let payload;
  try {
    payload = await parseWebhookPayload(request);
  } catch {
    return jsonResponse({ code: 400, msg: 'invalid payload' }, 400);
  }
  const adapted = adaptHardwarePayload(payload);
  if (adapted.error) {
    return jsonResponse({ code: 400, msg: adapted.error }, 400);
  }

  await forwardPushPlusMessage(env, adapted.message);
  return pushPlusSuccessResponse();
}

async function processCallback(request, env, url) {
  requireEnv(env, 'CALLBACK_TOKEN');
  requireEnv(env, 'STATE_SECRET');
  if (!env.FORWARDED_KV) throw new Error('Missing KV binding: FORWARDED_KV');

  const payload = await request.json().catch(() => ({}));
  const message = adaptPushPlusCallbackPayload(payload);
  if (!message) return;
  if (requestToken(request, url, CALLBACK_TOKEN_PATHS) !== env.CALLBACK_TOKEN) {
    console.warn('PushPlus callback token mismatch; skipped');
    return;
  }
  await forwardPushPlusMessage(env, message);
}

async function processWebhook(request, env, url) {
  requireEnv(env, 'CALLBACK_TOKEN');
  if (requestToken(request, url, CALLBACK_TOKEN_PATHS) !== env.CALLBACK_TOKEN) {
    return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
  }
  if (request.method !== 'POST') return pushPlusSuccessResponse();

  const payload = await parseWebhookPayload(request);
  await forwardPushPlusMessage(env, adaptPushPlusWebhookPayload(payload));
  return pushPlusSuccessResponse();
}

function handleCallback(request, env, ctx) {
  const url = new URL(request.url);
  console.log(JSON.stringify({
    event: 'pushplus_callback_request',
    method: request.method,
    pathKind: url.pathname.startsWith('/pushplus/callback/') ? 'path-token' : 'base',
    hasQueryToken: url.searchParams.has('token'),
    contentType: request.headers.get('content-type') || '',
    userAgent: request.headers.get('user-agent') || '',
  }));
  if (request.method === 'POST') {
    ctx.waitUntil(processCallback(request.clone(), env, url).catch(err => {
      console.error(`PushPlus callback processing failed: ${err.message}`);
    }));
  }
  return pushPlusSuccessResponse();
}

function pathWithPrefix(prefix) {
  return pathname => pathname === prefix || pathname.startsWith(`${prefix}/`);
}

// Every ingress shares one failure contract: log which route failed, answer
// 500 with a generic body. Declaring it once keeps a new route from inventing
// its own.
const ROUTES = [
  {
    match: (pathname, method) => method === 'GET' && pathname === '/health',
    handle: () => jsonResponse({ code: 200, msg: 'ok' }),
  },
  {
    match: pathname => pathname === '/',
    handle: () => pushPlusSuccessResponse(),
  },
  {
    match: pathname => pathname === '/smsforwarder/webhook',
    handle: (request, env) => processSmsForwarderWebhook(request, env),
    label: 'SmsForwarder webhook',
  },
  {
    match: pathWithPrefix('/device/webhook'),
    handle: (request, env, ctx, url) => processHardwareWebhook(request, env, url),
    label: 'Hardware webhook',
  },
  {
    match: pathWithPrefix('/pushplus/callback'),
    handle: (request, env, ctx) => handleCallback(request, env, ctx),
  },
  {
    match: pathWithPrefix('/pushplus/webhook'),
    handle: (request, env, ctx, url) => processWebhook(request, env, url),
  },
  {
    match: pathname => pathname === '/messages' || pathname === '/pushplus/messages',
    handle: (request, env, ctx, url) => processMessages(request, env, url),
  },
  {
    match: pathname => pathname === '/diagnostics/handled',
    handle: (request, env) => processHandledDiagnostic(request, env),
  },
  {
    match: pathname => pathname === '/diagnostics/telegram',
    handle: (request, env) => processTelegramDiagnostic(request, env),
  },
  {
    match: pathname => pathname.startsWith('/intercepts/leases/'),
    handle: (request, env, ctx, url) => processInterceptLease(request, env, url),
  },
];

async function dispatch(request, env, ctx) {
  const url = new URL(request.url);
  for (const route of ROUTES) {
    if (!route.match(url.pathname, request.method)) continue;
    try {
      return await route.handle(request, env, ctx, url);
    } catch (err) {
      console.error(route.label ? `${route.label} failed: ${err.message}` : err.message);
      return jsonResponse({ code: 500, msg: 'internal error' }, 500);
    }
  }
  return jsonResponse({ code: 404, msg: 'not found' }, 404);
}

export default {
  async scheduled(event, env, ctx) {
    const cron = event?.cron || '';
    if (cron === RECOVERY_CRON) {
      ctx.waitUntil(recoverPushPlusMessages(env)
        .then(result => {
          console.log(JSON.stringify({ event: 'pushplus_recovery', ...result }));
        })
        .catch(err => {
          console.error(`PushPlus recovery failed: ${err.message}`);
        }));
      return;
    }
    if (!cron || cron === CLEANUP_CRON) {
      ctx.waitUntil(cleanupPushPlusMessages(env)
        .then(result => {
          console.log(JSON.stringify({ event: 'pushplus_cleanup', ...result }));
        })
        .catch(err => {
          console.error(`PushPlus cleanup failed: ${err.message}`);
        }));
    }
  },

  async fetch(request, env, ctx) {
    return dispatch(request, env, ctx);
  },
};
