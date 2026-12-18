// Ingress adapters normalize each external webhook format into one canonical
// message shape: { sourceId, shortCode, url, sourceLabel, title, sender, sentAt, body, text }.

import { bearerToken } from './intercept-lease.js';
import { extractSmsContent, htmlToText, parseSmsFields, pickField } from './pipeline.js';
import { numberSetting as numberEnv } from './telegram.js';

export const CALLBACK_TOKEN_PATHS = ['/pushplus/callback/', '/pushplus/webhook/'];
export const HARDWARE_TOKEN_PATHS = ['/device/webhook/'];

const DEFAULT_SMSFORWARDER_MAX_CLOCK_SKEW_SECONDS = 60 * 60;

// PushPlus, SmsForwarder and the hardware gateway all put the shared secret in
// whichever place is easiest for them: a bearer header, a path segment or a
// query parameter. Only the path prefixes differ per ingress.
export function requestToken(request, url, pathPrefixes) {
  const bearer = bearerToken(request);
  if (bearer) return bearer;
  for (const prefix of pathPrefixes) {
    if (url.pathname.startsWith(prefix)) return decodeURIComponent(url.pathname.slice(prefix.length));
  }
  return url.searchParams.get('token') || '';
}

export async function tokensEqual(candidate, expected) {
  const encoder = new TextEncoder();
  const [candidateHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(candidate || ''))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(expected || ''))),
  ]);
  const left = new Uint8Array(candidateHash);
  const right = new Uint8Array(expectedHash);
  let mismatch = String(candidate || '').length ^ String(expected || '').length;
  for (let index = 0; index < left.length; index += 1) mismatch |= left[index] ^ right[index];
  return mismatch === 0;
}

export function shortCodeFromUrl(url) {
  const match = String(url || '').match(/\/shortMessage\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : '';
}

export async function parseWebhookPayload(request) {
  const contentType = request.headers.get('content-type') || '';
  const raw = await request.text();
  if (contentType.includes('application/json')) {
    return JSON.parse(raw || '{}');
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return { content: raw };
}

function decodeBase64Signature(value) {
  let normalized = String(value || '').trim().replace(/ /g, '+');
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    return null;
  }
  try {
    return Uint8Array.from(atob(normalized), character => character.charCodeAt(0));
  } catch {
    return null;
  }
}

let smsVerificationKey;
function smsKey(secret) {
  if (!smsVerificationKey || smsVerificationKey.secret !== secret) {
    const entry = {
      secret,
      promise: crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify'],
      ),
    };
    smsVerificationKey = entry;
    entry.promise.catch(() => { if (smsVerificationKey === entry) smsVerificationKey = undefined; });
  }
  return smsVerificationKey.promise;
}

export async function authorizeSmsForwarderPayload(payload, env) {
  const secret = String(env.SMSFORWARDER_WEBHOOK_SECRET || '');
  if (!secret) throw new Error('Missing env: SMSFORWARDER_WEBHOOK_SECRET');
  const timestamp = Number(payload.timestamp);
  const signature = decodeBase64Signature(payload.sign || payload.signature);
  if (!Number.isFinite(timestamp) || !signature?.length) return false;
  const maxClockSkewSeconds = numberEnv(
    env,
    'SMSFORWARDER_MAX_CLOCK_SKEW_SECONDS',
    DEFAULT_SMSFORWARDER_MAX_CLOCK_SKEW_SECONDS,
    { min: 60, max: 24 * 60 * 60 },
  );
  if (Math.abs(Date.now() - timestamp) > maxClockSkewSeconds * 1000) return false;
  const key = await smsKey(secret);
  return crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    new TextEncoder().encode(`${timestamp}\n${secret}`),
  );
}

function buildCanonicalDirectSms({ prefix, sourceId, rawContent, rawSender, rawSentAt }) {
  const normalizedContent = htmlToText(rawContent);
  const embeddedFields = parseSmsFields(normalizedContent);
  const sender = String(rawSender || embeddedFields.sender || '').trim();
  const sentAt = String(rawSentAt || embeddedFields.sentAt || '').trim();
  const body = extractSmsContent(normalizedContent);
  // Keep `#SMS` in `text` for keyword filtering compatibility while keeping `body` clean.
  const text = /(?:^|\n)\s*#SMS\b/i.test(normalizedContent)
    ? normalizedContent
    : [normalizedContent, '#SMS'].filter(Boolean).join('\n');

  return {
    sourceId: sourceId ? `${prefix}:${sourceId}` : '',
    sourceLabel: 'SMS',
    title: '短信转发',
    sender,
    sentAt,
    body,
    text,
  };
}

export function adaptSmsForwarderPayload(payload) {
  const sourceId = String(payload.sourceId || payload.source_id || '').trim();
  if (sourceId.length > 256) return { error: 'invalid sourceId' };

  const rawContent = payload.content || payload.message || payload.orgContent || payload.org_content || payload.text || '';
  const rawSender = payload.sender || payload.from || '';
  const rawSentAt = payload.sentAt || payload.sent_at || payload.receiveTime || payload.receive_time || '';

  return {
    message: buildCanonicalDirectSms({
      prefix: 'smsforwarder',
      sourceId,
      rawContent,
      rawSender,
      rawSentAt,
    }),
  };
}

export function adaptHardwarePayload(payload) {
  const sourceId = String(payload.sourceId || payload.source_id || '').trim();
  const rawSender = String(payload.sender || payload.from || '').trim();
  const rawSentAt = String(payload.sentAt || payload.sent_at || payload.timestamp || payload.time || '').trim();
  const rawContent = String(payload.content || payload.message || payload.text || '').trim();

  if (!rawContent || sourceId.length > 256 || rawSender.length > 256 || rawSentAt.length > 128 || rawContent.length > 64_000) {
    return { error: 'invalid SMS payload' };
  }

  return {
    message: buildCanonicalDirectSms({
      prefix: 'hardware',
      sourceId,
      rawContent,
      rawSender,
      rawSentAt,
    }),
  };
}

export function adaptPushPlusCallbackPayload(payload) {
  const messageInfo = payload?.messageInfo || {};
  const shortCode = messageInfo.shortCode || payload?.shortCode || '';
  const sendStatus = Number(messageInfo.sendStatus ?? payload?.sendStatus ?? 2);
  if (!shortCode || sendStatus !== 2) return null;
  return {
    shortCode,
    title: payload?.title || '短信转发',
  };
}

export function adaptPushPlusWebhookPayload(payload) {
  const content = payload.content || payload.text || payload.message || '';
  const title = payload.title || payload.messageTitle || pickField(content, ['标题', 'title']) || '短信转发';
  const urlValue = payload.url || payload.messageUrl || pickField(content, ['链接', 'url']) || '';
  const text = htmlToText(content);
  const shortCode = payload.shortCode || shortCodeFromUrl(urlValue);
  const result = {
    sourceId: shortCode || urlValue,
    shortCode,
    title,
    text,
    url: urlValue,
  };
  if (text) {
    const fields = parseSmsFields(text);
    result.sender = fields.sender;
    result.sentAt = fields.sentAt;
    result.body = extractSmsContent(text);
  }
  return result;
}
