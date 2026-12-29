import test from 'node:test';
import assert from 'node:assert/strict';

import { memoryKv } from '../test-support/kv.js';
import { loadWorker, memoryDurableObjects } from '../test-support/worker.js';

const LEASE = 'https://worker.example.test/intercepts/leases/login-code/run-1';
const CODE = '【示例平台】验证码135790，您正在登录示例平台';

async function setup(t, { telegram = () => Response.json({ ok: true, result: { message_id: 1 } }) } = {}) {
  const { default: worker, InterceptLeaseCoordinator } = await loadWorker();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const sent = [];
  const state = { telegram };
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(String(url)).hostname, 'api.telegram.org');
    const response = state.telegram();
    if (response.ok) sent.push(JSON.parse(options.body).text);
    return response;
  };
  const kv = memoryKv();
  const env = {
    CALLBACK_TOKEN: 'callback-token',
    INBOX_TOKEN: 'inbox-token',
    STATE_SECRET: 'state-secret',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    TELEGRAM_CHAT_ID: 'chat-id',
    TELEGRAM_RETRY_ATTEMPTS: '1',
    FORWARDED_KV: kv.binding,
  };
  env.INTERCEPT_LEASES = memoryDurableObjects(InterceptLeaseCoordinator, env);
  let count = 0;
  const lease = (method, body) => worker.fetch(new Request(LEASE, {
    method,
    headers: { authorization: 'Bearer inbox-token', 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  }), env, {});
  const receive = (content, shortCode = `sms-${count += 1}`) => worker.fetch(new Request(
    'https://worker.example.test/pushplus/webhook/callback-token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shortCode, title: '短信转发', content: `${content}\n发件号码: 10690000` }),
    },
  ), env, {});
  const inbox = () => [...kv.stored.keys()].filter(key => key.startsWith('inbox:')).length;
  const held = () => [...env.INTERCEPT_LEASES.storageFor('global').data.keys()].filter(key => key.startsWith('held:')).length;
  return { env, lease, receive, sent, inbox, held, state };
}

test('a login code that was read never reaches Telegram', async t => {
  const { lease, receive, sent, inbox, held } = await setup(t);
  assert.equal((await lease('PUT', { ttlSeconds: 120, words: ['示例平台'] })).status, 200);
  await receive(CODE, 'one');
  await receive(CODE, 'one');
  assert.deepEqual([sent.length, inbox(), held()], [0, 1, 1]);
  await lease('DELETE', { codeRead: true });
  await receive(CODE, 'one');
  assert.deepEqual([sent.length, held()], [0, 0]);
});

test('a login code that was not read is delivered once on release', async t => {
  const { lease, receive, sent, held } = await setup(t);
  await lease('PUT', { ttlSeconds: 120, words: ['示例平台'] });
  await receive(CODE);
  await lease('DELETE');
  await lease('DELETE');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /135790/);
  assert.equal(held(), 0);
});

test('a lease that just ends delivers the held code', async t => {
  const { env, lease, receive, sent, held } = await setup(t);
  await lease('PUT', { ttlSeconds: 3600, words: ['示例平台'] });
  const storage = env.INTERCEPT_LEASES.storageFor('global');
  assert.ok(storage.alarmAt <= Date.now() + 5 * 60 * 1000);
  await receive(CODE);
  await env.INTERCEPT_LEASES.runAlarm('global');
  assert.deepEqual([sent.length, held()], [0, 1]);
  assert.ok(storage.alarmAt);
  for (const value of storage.data.values()) if (value.expiresAt) value.expiresAt = Date.now() - 1;
  await env.INTERCEPT_LEASES.runAlarm('global');
  assert.deepEqual([sent.length, held()], [1, 0]);
});

test('a rejected delivery of a held code is tried again', async t => {
  const { env, lease, receive, sent, held, state } = await setup(t, {
    telegram: () => Response.json({ ok: false, error_code: 400 }, { status: 400 }),
  });
  await lease('PUT', { ttlSeconds: 120, words: ['示例平台'] });
  await receive(CODE);
  await lease('DELETE');
  assert.deepEqual([sent.length, held()], [0, 1]);
  assert.ok(env.INTERCEPT_LEASES.storageFor('global').alarmAt);
  state.telegram = () => Response.json({ ok: true, result: { message_id: 1 } });
  await env.INTERCEPT_LEASES.runAlarm('global');
  assert.deepEqual([sent.length, held()], [1, 0]);
});

test('other messages are forwarded while a code is expected', async t => {
  const { lease, receive, sent } = await setup(t);
  await lease('PUT', { ttlSeconds: 120, words: ['示例平台'] });
  await receive('【示例银行】验证码246810，用于付款');
  await receive('【示例平台】您的申请已受理');
  assert.equal(sent.length, 2);
  await lease('DELETE', { codeRead: true });
  await receive(CODE);
  assert.equal(sent.length, 3);
});

test('a held lease needs the words of the expected message', async t => {
  const { lease } = await setup(t);
  for (const words of [undefined, [], [''], ['x'], 'text', [1]]) {
    assert.equal((await lease('PUT', { ttlSeconds: 120, words })).status, 400);
  }
});
