// Telegram HTML message rendering and chunking.
//
// Keeps presentation templates separate from routing, recovery, and forwarding
// orchestration so notification formatting can evolve independently.

import { extractSmsContent, parseSmsFields } from './pipeline.js';

const TELEGRAM_MAX_LENGTH = 3900;

export function escapeTelegramHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildTelegramText(message) {
  const fields = parseSmsFields(message.text);
  const sender = message.sender || fields.sender;
  const sentAt = message.sentAt || fields.sentAt;
  const smsContent = message.body !== undefined ? message.body : extractSmsContent(message.text);
  return [
    `📩 <b>${escapeTelegramHtml(message.sourceLabel || 'PushPlus SMS')}</b>`,
    `发件人：${escapeTelegramHtml(sender || '-')}`,
    `发件时间：${escapeTelegramHtml(sentAt || '-')}`,
    '',
    '<b>短信内容：</b>',
    escapeTelegramHtml(smsContent || '-'),
  ].join('\n');
}

export function buildRecoveryAlertText({ forwarded, processed, failed }) {
  const safeForwarded = Number(forwarded || 0);
  const safeProcessed = Number(processed || 0);
  const safeFailed = Number(failed || 0);
  return [
    '⚠️ <b>PushPlus 漏发兜底通知</b>',
    `已自动补发 <b>${safeForwarded}</b> 条实时推送遗漏的短信`,
    '',
    `• 补发成功：<code>${safeForwarded}</code> 条`,
    `• 本次处理：<code>${safeProcessed}</code> 条`,
    `• 处理失败：<code>${safeFailed}</code> 条`,
  ].join('\n');
}

// Telegram rejects messages over 4096 characters; chunks are cut on a newline
// when one exists in the last 40% of the window.
export function splitTelegramText(text, maxLength = TELEGRAM_MAX_LENGTH) {
  const source = String(text || '');
  if (source.length <= maxLength) return [source];
  const chunks = [];
  let rest = source;
  while (rest.length > maxLength) {
    let cut = rest.lastIndexOf('\n', maxLength);
    if (cut < Math.floor(maxLength * 0.6)) cut = maxLength;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}
