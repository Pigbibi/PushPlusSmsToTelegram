// Ordered message forwarding pipeline and KV dedupe/inbox state.
//
// Each stage accepts a shared pipeline context and either returns an outcome
// (`{ done: true, outcome }`) to short-circuit or `{ done: false }` to continue.

import {
  DEDUPE_KEY_PREFIX,
  FORWARDED_TTL_SECONDS,
  findEffectiveInterceptRule,
  holdLoginCode,
  interceptLeaseCoordinator,
} from './intercept-lease.js';
import {
  interceptShouldSilence,
  interceptShouldStore,
  messageSourceIds,
  parseSmsFields,
  sha256Hex,
} from './pipeline.js';
import { buildTelegramText, splitTelegramText } from './telegram-formatter.js';

const INBOX_TTL_SECONDS = 60 * 60 * 30;
const IGNORED_DEDUPE_TTL_SECONDS = 60 * 60 * 24 * 30;
const inboxSnapshots = new WeakMap();

export function requireEnv(env, name) {
  if (!env[name]) throw new Error(`Missing env: ${name}`);
}

export async function dedupeKey(sourceId, env) {
  return `${DEDUPE_KEY_PREFIX}${await sha256Hex(`${env.STATE_SECRET || ''}:${sourceId}`)}`;
}

async function dedupeKeys(sourceIds, env) {
  return Promise.all(sourceIds.map(sourceId => dedupeKey(sourceId, env)));
}

async function existingDedupeValue(keys, env) {
  for (const key of keys) {
    const value = await env.FORWARDED_KV.get(key);
    if (value) return value;
  }
  return '';
}

async function putDedupeKeys(keys, value, env, expirationTtl = FORWARDED_TTL_SECONDS) {
  await Promise.all(keys.map(key => env.FORWARDED_KV.put(key, value, { expirationTtl })));
}

export async function alreadyForwarded(shortCode, env) {
  requireEnv(env, 'STATE_SECRET');
  if (!env.FORWARDED_KV) throw new Error('Missing KV binding: FORWARDED_KV');
  return Boolean(await env.FORWARDED_KV.get(await dedupeKey(shortCode, env)));
}

async function inboxKey(sourceId, receivedAt, env) {
  return `inbox:${String(receivedAt || Date.now()).padStart(13, '0')}:${await sha256Hex(`${env.STATE_SECRET || ''}:${sourceId}`)}`;
}

export function invalidateInboxSnapshot(env) {
  if (env.FORWARDED_KV) inboxSnapshots.delete(env.FORWARDED_KV);
}

export async function inboxMessages(store) {
  let entry = inboxSnapshots.get(store);
  if (!entry || entry.until <= Date.now()) {
    entry = {
      until: Date.now() + 5000,
      promise: (async () => {
        const list = await store.list({ prefix: 'inbox:' });
        const messages = [];
        for (const key of list.keys) {
          const raw = await store.get(key.name);
          if (raw) messages.push(JSON.parse(raw));
        }
        return messages;
      })(),
    };
    inboxSnapshots.set(store, entry);
    entry.promise.catch(() => { if (inboxSnapshots.get(store) === entry) inboxSnapshots.delete(store); });
  }
  return entry.promise;
}

export async function storeInboxMessage(env, message) {
  if (!env.FORWARDED_KV) throw new Error('Missing KV binding: FORWARDED_KV');
  const text = message.text || '';
  if (!text) return;
  const fields = parseSmsFields(text);
  const sender = message.sender || fields.sender || '';
  const timestamp = Number(message.receivedAt);
  const receivedAt = Number.isFinite(timestamp) ? timestamp : Date.now();
  const sourceId = message.sourceId || message.shortCode || message.url || await sha256Hex(`${message.title || ''}\n${text}`);
  const key = await inboxKey(sourceId, receivedAt, env);
  // Readers reuse a short-lived snapshot; drop it before and after the write
  // so a read that started during the write cannot stick around as a stale hit.
  invalidateInboxSnapshot(env);
  try {
    await env.FORWARDED_KV.put(key, JSON.stringify({
      id: sourceId,
      sender,
      text,
      receivedAt,
      title: message.title || '',
    }), { expirationTtl: INBOX_TTL_SECONDS });
  } finally {
    invalidateInboxSnapshot(env);
  }
}

async function enrichMessageStage(ctx) {
  const { env, message, fetchPushPlusDetail } = ctx;
  let text = message.text || '';
  let enriched = false;
  if (!text && message.shortCode) {
    text = await fetchPushPlusDetail(env, message.shortCode);
    enriched = true;
  }
  if (!text) return { done: true, outcome: 'empty' };
  if (enriched) {
    const nextMessage = { ...message, text };
    delete nextMessage.body;
    delete nextMessage.sender;
    delete nextMessage.sentAt;
    ctx.message = nextMessage;
  } else {
    ctx.message = { ...message, text };
  }
  return { done: false };
}

async function dedupeStage(ctx) {
  const { env, message } = ctx;
  const sourceIds = await messageSourceIds(message, message.text);
  if (!sourceIds.length) return { done: true, outcome: 'empty' };
  const keys = await dedupeKeys(sourceIds, env);
  const existingValue = await existingDedupeValue(keys, env);
  if (existingValue) {
    await putDedupeKeys(keys, `duplicate:${String(existingValue).slice(0, 128)}`, env);
    return { done: true, outcome: 'duplicates' };
  }
  ctx.keys = keys;
  return { done: false };
}

function telegramChunks(message) {
  return splitTelegramText(buildTelegramText({
    title: message.title || '短信转发',
    sourceLabel: message.sourceLabel,
    sender: message.sender,
    sentAt: message.sentAt,
    body: message.body,
    text: message.text,
  }));
}

async function interceptStage(ctx) {
  const { env, message, keys } = ctx;
  const intercept = await findEffectiveInterceptRule(message, env);
  const interceptRule = intercept.rule;
  // Hold first, then show the code to the holder: it may end the lease as soon
  // as it can read the code.
  if (intercept.hold && await holdLoginCode(env, { lease: intercept.hold, keys, chunks: telegramChunks(message) })) {
    await storeInboxMessage(env, message);
    await putDedupeKeys(keys, 'intercept:login-code', env);
    console.log(JSON.stringify({ event: 'intercept_decision', decision: 'held', leased: true, presets: intercept.presets }));
    return { done: true, outcome: 'intercepted' };
  }
  if (interceptRule) {
    if (interceptShouldStore(interceptRule)) {
      await storeInboxMessage(env, message);
      ctx.inboxStored = true;
    }
    if (interceptShouldSilence(interceptRule)) {
      const response = await interceptLeaseCoordinator(env, 'sms-delivery').fetch(new Request(
        'https://intercept-leases.internal/suppress',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keys }),
        },
      ));
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !['suppressed', 'duplicates'].includes(result.state)) {
        throw new Error('Durable suppression not confirmed');
      }
      await putDedupeKeys(keys, `intercept:${interceptRule.name || 'silence'}`, env);
      console.log(JSON.stringify({
        event: 'intercept_decision',
        decision: 'silenced',
        rule: interceptRule.name || 'silence',
        leased: intercept.leased,
        presets: intercept.presets,
      }));
      return { done: true, outcome: 'intercepted' };
    }
  }
  if (intercept.leased) {
    // A held lease that matches nothing is the failure mode that lets an OTP
    // reach Telegram, so record it instead of failing silently.
    console.warn(JSON.stringify({
      event: 'intercept_decision',
      decision: 'no_rule_match_while_leased',
      leased: true,
      presets: intercept.presets,
    }));
  }
  return { done: false };
}

async function keywordFilterStage(ctx) {
  const { env, message, keys } = ctx;
  if (env.MESSAGE_TITLE_KEYWORD && !String(message.title || '').includes(env.MESSAGE_TITLE_KEYWORD)) {
    await putDedupeKeys(keys, 'ignored', env, IGNORED_DEDUPE_TTL_SECONDS);
    return { done: true, outcome: 'filtered' };
  }
  if (env.MESSAGE_BODY_KEYWORD && !message.text.includes(env.MESSAGE_BODY_KEYWORD)) {
    await putDedupeKeys(keys, 'ignored', env, IGNORED_DEDUPE_TTL_SECONDS);
    return { done: true, outcome: 'filtered' };
  }
  return { done: false };
}

async function deliverTelegramStage(ctx) {
  const { env, message, keys } = ctx;
  requireEnv(env, 'TELEGRAM_BOT_TOKEN');
  requireEnv(env, 'TELEGRAM_CHAT_ID');
  const response = await interceptLeaseCoordinator(env, 'sms-delivery').fetch(new Request(
    'https://intercept-leases.internal/deliver',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keys, chunks: telegramChunks(message) }),
    },
  ));
  const result = await response.json();
  if (!response.ok || !['forwarded', 'duplicates'].includes(result.state)) {
    throw new Error('Telegram delivery not confirmed; durable review may be required');
  }
  await putDedupeKeys(keys, new Date().toISOString(), env);
  if (result.state === 'forwarded' && !ctx.inboxStored) {
    await storeInboxMessage(env, message);
    ctx.inboxStored = true;
  }
  return { done: true, outcome: result.state };
}

const FORWARDING_STAGES = [
  enrichMessageStage,
  dedupeStage,
  interceptStage,
  keywordFilterStage,
  deliverTelegramStage,
];

export async function forwardMessage(env, message, { fetchPushPlusDetail } = {}) {
  requireEnv(env, 'STATE_SECRET');
  if (!env.FORWARDED_KV) throw new Error('Missing KV binding: FORWARDED_KV');

  const ctx = {
    env,
    message,
    fetchPushPlusDetail,
    keys: [],
  };
  for (const stage of FORWARDING_STAGES) {
    const step = await stage(ctx);
    if (step?.done) return step.outcome;
  }
  throw new Error('Forwarding pipeline ended without outcome');
}
