import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

function read(relativePath) {
  return fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

test('scheduled monitor checks production ingress quietly', () => {
  const workflow = read('.github/workflows/delivery-monitor.yml');
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /13 \* \* \* \*/);
  assert.match(workflow, /PUSHPLUS_VPS_RELAY_BASE_URL/);
  assert.match(workflow, /PUSHPLUS_MONITOR_DELIVERY_ATTEMPTS:\s*3/);
  assert.match(workflow, /isTransientDeliveryFailure/);
  assert.match(workflow, /deliveryAttempt < deliveryAttempts/);
  assert.match(workflow, /sendMessageResult/);
  assert.match(workflow, /diagnostics\/telegram/);
  assert.match(workflow, /secrets\.INBOX_TOKEN/);
  assert.match(workflow, /Relay health monitor/);
  assert.doesNotMatch(workflow, /#SMS/);
  assert.doesNotMatch(workflow, /api\.telegram\.org[^\n]*sendMessage/);
  assert.doesNotMatch(workflow, /secrets\.TELEGRAM_BOT_TOKEN/);
});

test('deployment exposes direct-ingress auth and bounded Telegram retry settings', () => {
  const workflow = read('.github/workflows/deploy.yml');
  const runtimeWorkflow = read('.github/workflows/configure-worker-runtime.yml');
  const wrangler = read('wrangler.example.toml');
  assert.match(workflow, /secrets\.FORWARDED_KV_NAMESPACE_ID/);
  assert.match(workflow, /wrangler\.example\.toml/);
  assert.doesNotMatch(workflow, /wrangler secret put/);
  assert.match(runtimeWorkflow, /secrets\.SMSFORWARDER_WEBHOOK_SECRET/);
  assert.match(runtimeWorkflow, /SMSFORWARDER_WEBHOOK_SECRET/);
  assert.match(runtimeWorkflow, /secrets\.HARDWARE_WEBHOOK_TOKEN/);
  assert.match(runtimeWorkflow, /HARDWARE_WEBHOOK_TOKEN/);
  for (const setting of [
    'SMSFORWARDER_MAX_CLOCK_SKEW_SECONDS',
    'TELEGRAM_RETRY_ATTEMPTS',
    'TELEGRAM_RETRY_DELAY_MS',
    'TELEGRAM_TIMEOUT_MS',
  ]) {
    assert.match(wrangler, new RegExp(setting));
  }
});
