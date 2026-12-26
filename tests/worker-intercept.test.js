import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

import { loadWorker, memoryDurableObjects } from '../test-support/worker.js';

test('worker stores and silences a successful Telecom claim receipt', async () => {
  const { default: worker } = await loadWorker();
  const originalFetch = globalThis.fetch;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const stored = new Map();
  let fetchCalls = 0;
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('Telegram must not receive an intercepted receipt');
  };

  try {
    const response = await worker.fetch(new Request(
      'https://worker.example.test/pushplus/webhook/callback-token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          shortCode: 'receipt-test',
          title: '短信转发',
          content: [
            '【办理提醒】尊敬的客户，您已通过wap电子渠道成功办理测试语音包（方案编号TEST-PLAN），本月有效',
            '发件号码: 10000',
          ].join('\n'),
        }),
      },
    ), {
      CALLBACK_TOKEN: 'callback-token',
      STATE_SECRET: 'state-secret',
      TELEGRAM_BOT_TOKEN: 'telegram-token',
      TELEGRAM_CHAT_ID: 'chat-id',
      SMS_INTERCEPT_PRESETS: 'telecom-claim-silent',
      TELECOM_CONFIRM_PRODUCT_KEYWORD: '测试语音包',
      TELECOM_CONFIRM_PLAN_ID: 'TEST-PLAN',
      FORWARDED_KV: {
        get: async key => stored.get(key) || null,
        put: async (key, value) => stored.set(key, value),
      },
    }, {});

    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      delete globalThis.crypto;
    }
  }

  assert.equal(fetchCalls, 0);
  assert.equal([...stored.values()].some(value => value === 'intercept:telecom-claim-success'), true);
  const inboxEntry = [...stored.entries()].find(([key]) => key.startsWith('inbox:'));
  assert.equal(JSON.parse(inboxEntry?.[1] || '{}').sender, '10000');
});

test('worker intercepts Guangdong OTP only while a workflow lease is active', async () => {
  const { default: worker, InterceptLeaseCoordinator } = await loadWorker();
  const originalFetch = globalThis.fetch;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const stored = new Map();
  const leaseStorage = new Map();
  let telegramCalls = 0;
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  globalThis.fetch = async url => {
    assert.equal(new URL(String(url)).hostname, 'api.telegram.org');
    telegramCalls += 1;
    return Response.json({ ok: true, result: { message_id: 1 } });
  };

  const kv = {
    get: async key => stored.get(key) || null,
    put: async (key, value) => stored.set(key, value),
  };
  const coordinator = new InterceptLeaseCoordinator({
    storage: {
      list: async ({ prefix }) => new Map(
        [...leaseStorage].filter(([key]) => key.startsWith(prefix)),
      ),
      get: async key => leaseStorage.get(key),
      put: async (key, value) => leaseStorage.set(key, value),
      delete: async keyOrKeys => {
        for (const key of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) leaseStorage.delete(key);
      },
    },
  });
  const env = {
    CALLBACK_TOKEN: 'callback-token',
    INBOX_TOKEN: 'inbox-token',
    STATE_SECRET: 'state-secret',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    TELEGRAM_CHAT_ID: 'chat-id',
    FORWARDED_KV: kv,
    INTERCEPT_LEASES: {
      getByName: name => name === 'sms-delivery' ? deliveries.getByName(name) : ({
        fetch: request => coordinator.fetch(
          typeof request === 'string' ? new Request(request) : request,
        ),
      }),
    },
  };

  const deliveries = memoryDurableObjects(InterceptLeaseCoordinator, env);
  const sendWebhook = shortCode => worker.fetch(new Request(
    'https://worker.example.test/pushplus/webhook/callback-token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        shortCode,
        title: '短信转发',
        content: '广东政务服务统一身份认证验证码是123456\n发件号码: 10690000',
      }),
    },
  ), env, {});

  try {
    const acquireResponse = await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/guangdong-sso-auth/run-123',
      {
        method: 'PUT',
        headers: {
          authorization: 'Bearer inbox-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ttlSeconds: 3600 }),
      },
    ), env, {});
    assert.equal(acquireResponse.status, 200);
    const leaseKey = 'lease:guangdong-sso-auth:run-123';
    assert.equal(Number(leaseStorage.get(leaseKey)?.expiresAt) > Date.now(), true);

    assert.equal((await sendWebhook('leased-message')).status, 200);
    assert.equal(telegramCalls, 0);
    assert.equal([...stored.values()].some(value => value === 'intercept:guangdong-sso-auth'), true);
    assert.equal([...stored.keys()].some(key => key.startsWith('inbox:')), true);

    const releaseResponse = await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/guangdong-sso-auth/run-123',
      {
        method: 'DELETE',
        headers: { authorization: 'Bearer inbox-token' },
      },
    ), env, {});
    assert.equal(releaseResponse.status, 200);
    assert.equal(leaseStorage.has(leaseKey), false);

    assert.equal((await sendWebhook('unleased-message')).status, 200);
    assert.equal(telegramCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      delete globalThis.crypto;
    }
  }
});

test('intercept lease writes require the protected inbox bearer token', async () => {
  const { default: worker } = await loadWorker();
  const response = await worker.fetch(new Request(
    'https://worker.example.test/intercepts/leases/telecom-claim-silent/run-123',
    { method: 'PUT' },
  ), {
    INBOX_TOKEN: 'inbox-token',
    FORWARDED_KV: {},
  }, {});

  assert.equal(response.status, 401);
});

test('intercept coordinator keeps a preset active until every workflow lease ends', async () => {
  const { InterceptLeaseCoordinator } = await loadWorker();
  const stored = new Map();
  const coordinator = new InterceptLeaseCoordinator({
    storage: {
      list: async ({ prefix }) => new Map([...stored].filter(([key]) => key.startsWith(prefix))),
      put: async (key, value) => stored.set(key, value),
      delete: async keyOrKeys => {
        for (const key of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) stored.delete(key);
      },
    },
  });
  const put = leaseId => coordinator.fetch(new Request(
    `https://intercept-leases.internal/intercepts/leases/telecom-claim-silent/${leaseId}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ttlSeconds: 60 }),
    },
  ));
  const remove = leaseId => coordinator.fetch(new Request(
    `https://intercept-leases.internal/intercepts/leases/telecom-claim-silent/${leaseId}`,
    { method: 'DELETE' },
  ));
  const activePresets = async () => {
    const response = await coordinator.fetch(new Request('https://intercept-leases.internal/active'));
    return (await response.json()).presets;
  };

  await put('run-1');
  await put('run-2');
  await remove('run-1');
  assert.deepEqual(await activePresets(), ['telecom-claim-silent']);
  await remove('run-2');
  assert.deepEqual(await activePresets(), []);

  stored.set('lease:telecom-claim-silent:expired', { expiresAt: Date.now() - 1 });
  assert.deepEqual(await activePresets(), []);
  assert.equal(stored.has('lease:telecom-claim-silent:expired'), false);
});

test('a held lease silences an SSO OTP even when the configured sender differs', async () => {
  const { default: worker, InterceptLeaseCoordinator } = await loadWorker();
  const originalFetch = globalThis.fetch;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const stored = new Map();
  const leaseStorage = new Map();
  let telegramCalls = 0;
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  globalThis.fetch = async url => {
    assert.equal(new URL(String(url)).hostname, 'api.telegram.org');
    telegramCalls += 1;
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  const deliveries = {};
  const coordinator = new InterceptLeaseCoordinator({
    storage: {
      list: async ({ prefix }) => new Map(
        [...leaseStorage].filter(([key]) => key.startsWith(prefix)),
      ),
      get: async key => leaseStorage.get(key),
      put: async (key, value) => leaseStorage.set(key, value),
      delete: async keyOrKeys => {
        for (const key of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) leaseStorage.delete(key);
      },
    },
  });
  const env = {
    CALLBACK_TOKEN: 'callback-token',
    INBOX_TOKEN: 'inbox-token',
    STATE_SECRET: 'state-secret',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    TELEGRAM_CHAT_ID: 'chat-id',
    // A stale sender guard must not defeat the lease.
    GUANGDONG_SMS_SENDER: '10086',
    FORWARDED_KV: {
      get: async key => stored.get(key) || null,
      put: async (key, value) => stored.set(key, value),
    },
    INTERCEPT_LEASES: {
      getByName: name => name === 'sms-delivery' ? deliveries.getByName(name) : ({
        fetch: request => coordinator.fetch(
          typeof request === 'string' ? new Request(request) : request,
        ),
      }),
    },
  };
  Object.assign(deliveries, memoryDurableObjects(InterceptLeaseCoordinator, env));

  try {
    await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/guangdong-sso-auth/run-456',
      {
        method: 'PUT',
        headers: { authorization: 'Bearer inbox-token', 'content-type': 'application/json' },
        body: JSON.stringify({ ttlSeconds: 600 }),
      },
    ), env, {});

    const response = await worker.fetch(new Request(
      'https://worker.example.test/pushplus/webhook/callback-token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          shortCode: 'leased-mismatched-sender',
          title: '短信转发',
          content: '【政务短信平台】本次短信验证码为243073，有效期5分钟，请勿泄露。省统一身份认证平台\n发件号码: 10686353020',
        }),
      },
    ), env, {});
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      delete globalThis.crypto;
    }
  }

  assert.equal(telegramCalls, 0);
  assert.equal([...stored.values()].some(value => value === 'intercept:guangdong-sso-auth'), true);
});

test('silenced OTP stays durably suppressed across KV reset after lease release', async () => {
  const { default: worker, InterceptLeaseCoordinator } = await loadWorker({ withCoordinator: false });
  const originalFetch = globalThis.fetch;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const originalNow = Date.now;
  const stored = new Map();
  let telegramCalls = 0;

  Date.now = () => Date.UTC(2026, 5, 6, 12, 0, 0);
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  globalThis.fetch = async url => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/common/openApi/getAccessKey') {
      return Response.json({ code: 200, msg: 'ok', data: { accessKey: 'access-key' } });
    }
    if (parsed.pathname === '/api/open/message/list') {
      return Response.json({
        code: 200,
        msg: 'ok',
        data: {
          pages: 1,
          list: [
            { shortCode: 'silenced-otp-1', title: '短信转发', updateTime: '2026-06-06 19:30:00' },
          ],
        },
      });
    }
    if (parsed.pathname === '/shortMessage/silenced-otp-1') {
      return new Response([
        '<title>短信转发 - pushplus(推送加)</title>',
        '<div>短信转发</div>',
        '<div>example-user</div>',
        '<div>2026-06-06 19:30:01</div>',
        '<p>【政务短信平台】本次短信验证码为123456，有效期5分钟。省统一身份认证平台</p>',
        '<p>发件号码: 10690000</p>',
        '<p>发件时间: 2026/06/06 19:30:00</p>',
        '<p>#SMS</p>',
      ].join('\n'));
    }
    if (parsed.hostname === 'api.telegram.org') {
      telegramCalls += 1;
      return Response.json({ ok: true, result: { message_id: telegramCalls } });
    }
    throw new Error(`unexpected fetch ${parsed.pathname}`);
  };

  const env = {
    CALLBACK_TOKEN: 'callback-token',
    INBOX_TOKEN: 'inbox-token',
    STATE_SECRET: 'state-secret',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    TELEGRAM_CHAT_ID: 'chat-id',
    PUSHPLUS_TOKEN: 'token',
    PUSHPLUS_SECRET_KEY: 'secret-key',
    PUSHPLUS_RECOVERY_ENABLED: 'true',
    PUSHPLUS_RECOVERY_MODE: 'unhandled',
    PUSHPLUS_RECOVERY_NOT_BEFORE: '2026-06-06T10:00:00.000Z',
    PUSHPLUS_RECOVERY_TITLE_KEYWORD: '短信转发',
    MESSAGE_BODY_KEYWORD: '#SMS',
    FORWARDED_KV: {
      get: async key => stored.get(key) || null,
      put: async (key, value) => stored.set(key, value),
    },
  };
  const namespace = memoryDurableObjects(InterceptLeaseCoordinator, env);
  env.INTERCEPT_LEASES = namespace;

  try {
    await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/guangdong-sso-auth/run-789',
      {
        method: 'PUT',
        headers: { authorization: 'Bearer inbox-token', 'content-type': 'application/json' },
        body: JSON.stringify({ ttlSeconds: 600 }),
      },
    ), env, {});

    const intercepted = await worker.fetch(new Request(
      'https://worker.example.test/pushplus/webhook/callback-token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          shortCode: 'silenced-otp-1',
          title: '短信转发',
          content: [
            '【政务短信平台】本次短信验证码为123456，有效期5分钟。省统一身份认证平台',
            '发件号码: 10690000',
            '发件时间: 2026/06/06 19:30:00',
            '#SMS',
          ].join('\n'),
        }),
      },
    ), env, {});
    assert.equal(intercepted.status, 200);
    assert.equal(telegramCalls, 0);

    await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/guangdong-sso-auth/run-789',
      {
        method: 'DELETE',
        headers: { authorization: 'Bearer inbox-token' },
      },
    ), env, {});

    // Simulate switching to an empty KV namespace and reconstructing the DO.
    stored.clear();
    namespace.rebuild('sms-delivery');

    const pending = [];
    await worker.scheduled({ cron: '3,13,23,33,43,53 * * * *' }, env, {
      waitUntil: promise => pending.push(promise),
    });
    await Promise.all(pending);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      delete globalThis.crypto;
    }
    Date.now = originalNow;
  }

  assert.equal(telegramCalls, 0);
  const deliveryRecords = [...namespace.storageFor('sms-delivery').data.values()];
  assert.equal(deliveryRecords.length > 0, true);
  assert.equal(deliveryRecords.every(record => record.state === 'completed' && record.confirmedChunks === 0), true);
  assert.equal(JSON.stringify(deliveryRecords).includes('123456'), false);
});

test('worker intercepts WoMail OTPs only during active lease, rejects Court Online lease, and keeps unrelated SMS', async () => {
  const { default: worker, InterceptLeaseCoordinator } = await loadWorker();
  const originalFetch = globalThis.fetch;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const stored = new Map();
  let telegramCalls = 0;
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  globalThis.fetch = async url => {
    assert.equal(new URL(String(url)).hostname, 'api.telegram.org');
    telegramCalls += 1;
    return Response.json({ ok: true, result: { message_id: telegramCalls } });
  };

  const kv = {
    get: async key => stored.get(key) || null,
    put: async (key, value) => stored.set(key, value),
  };
  const env = {
    CALLBACK_TOKEN: 'callback-token',
    INBOX_TOKEN: 'inbox-token',
    STATE_SECRET: 'state-secret',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    TELEGRAM_CHAT_ID: 'chat-id',
    FORWARDED_KV: kv,
  };
  const namespace = memoryDurableObjects(InterceptLeaseCoordinator, env);
  env.INTERCEPT_LEASES = namespace;

  const postSms = (shortCode, content) => worker.fetch(new Request(
    'https://worker.example.test/pushplus/webhook/callback-token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shortCode, title: '短信转发', content }),
    },
  ), env, {});

  try {
    // Without lease, WoMail OTP forwards to Telegram normally.
    const before = await postSms('wo-before', '【沃邮箱】登录验证码为654321\n发件号码: 10010');
    assert.equal(before.status, 200);
    assert.equal(telegramCalls, 1);

    // Acquire womail-login lease -> WoMail and Unicom Online OTPs are silenced and stored.
    const acqWo = await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/womail-login/run-wo-1',
      {
        method: 'PUT',
        headers: { authorization: 'Bearer inbox-token', 'content-type': 'application/json' },
        body: JSON.stringify({ ttlSeconds: 60 }),
      },
    ), env, {});
    assert.equal(acqWo.status, 200);

    const duringWo = await postSms('wo-during', '【沃邮箱】登录验证码为654322\n发件号码: 10010');
    assert.equal(duringWo.status, 200);
    assert.equal(telegramCalls, 1);

    const duringWoOnline = await postSms('wo-online-during', '【联通在线】验证码：654329，有效期5分钟，如非本人操作，请忽略此短信。\n发件号码: 10680000');
    assert.equal(duringWoOnline.status, 200);
    assert.equal(telegramCalls, 1);

    const unrelatedDuringLease = await postSms('other-during', '【某银行】您的尾号0000账户收入100元\n发件号码: 95500');
    assert.equal(unrelatedDuringLease.status, 200);
    assert.equal(telegramCalls, 2);

    const relWo = await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/womail-login/run-wo-1',
      { method: 'DELETE', headers: { authorization: 'Bearer inbox-token' } },
    ), env, {});
    assert.equal(relWo.status, 200);

    const afterWo = await postSms('wo-after', '【联通在线】验证码：654323，有效期5分钟\n发件号码: 10680000');
    assert.equal(afterWo.status, 200);
    assert.equal(telegramCalls, 3);

    const acqCourt = await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/court-online-login/run-court-1',
      {
        method: 'PUT',
        headers: { authorization: 'Bearer inbox-token', 'content-type': 'application/json' },
        body: JSON.stringify({ ttlSeconds: 300 }),
      },
    ), env, {});
    assert.equal(acqCourt.status, 400);

    const acqGd = await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/guangdong-sso-auth/run-gd-1',
      {
        method: 'PUT',
        headers: { authorization: 'Bearer inbox-token', 'content-type': 'application/json' },
        body: JSON.stringify({ ttlSeconds: 300 }),
      },
    ), env, {});
    assert.equal(acqGd.status, 200);

    const petitionSms = await postSms('petition-during', '【广东信访】您的网上信访验证码为778899\n发件号码: 10690001');
    assert.equal(petitionSms.status, 200);
    assert.equal(telegramCalls, 4);

    const courtSms = await postSms('court-during', '【人民法院在线服务】您的短信验证码为778899\n发件号码: 10690001');
    assert.equal(courtSms.status, 200);
    assert.equal(telegramCalls, 5);

    const relGd = await worker.fetch(new Request(
      'https://worker.example.test/intercepts/leases/guangdong-sso-auth/run-gd-1',
      { method: 'DELETE', headers: { authorization: 'Bearer inbox-token' } },
    ), env, {});
    assert.equal(relGd.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      delete globalThis.crypto;
    }
  }

  assert.equal([...stored.values()].includes('intercept:womail-login'), true);
});

test('worker stores forwarded non-intercepted SMS in private inbox with 30h TTL', async () => {
  const { default: worker } = await loadWorker();
  const originalFetch = globalThis.fetch;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const stored = new Map();
  const ttls = new Map();
  let telegramCalls = 0;
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    if (parsed.protocol === 'https:' && parsed.hostname === 'api.telegram.org') {
      telegramCalls += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const env = {
    CALLBACK_TOKEN: 'callback-token',
    STATE_SECRET: 'state-secret',
    INBOX_TOKEN: 'inbox-token',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    TELEGRAM_CHAT_ID: 'chat-id',
    INTERCEPT_LEASE_COORDINATOR: memoryDurableObjects(),
    FORWARDED_KV: {
      get: async key => stored.get(key) || null,
      put: async (key, value, opts) => {
        stored.set(key, value);
        if (opts && typeof opts.expirationTtl === 'number') {
          ttls.set(key, opts.expirationTtl);
        }
      },
      list: async ({ prefix = '' } = {}) => ({
        keys: [...stored.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })),
      }),
    },
  };

  try {
    const webhookRes = await worker.fetch(new Request(
      'https://worker.example.test/pushplus/webhook/callback-token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          shortCode: 'forwarded-legal-sms',
          title: '短信转发',
          content: [
            '【人民法院】您有新的电子送达文书，请及时查阅。',
            '发件号码: 12368',
          ].join('\n'),
        }),
      },
    ), env, {});
    assert.equal(webhookRes.status, 200);
    assert.equal(telegramCalls, 1);

    const inboxKeys = [...stored.keys()].filter(k => k.startsWith('inbox:'));
    assert.equal(inboxKeys.length, 1);
    assert.equal(ttls.get(inboxKeys[0]), 60 * 60 * 30);

    const inboxRes = await worker.fetch(new Request(
      'https://worker.example.test/messages?since=0&limit=30',
      { headers: { authorization: 'Bearer inbox-token' } },
    ), env, {});
    assert.equal(inboxRes.status, 200);
    const body = await inboxRes.json();
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].sender, '12368');
    assert.match(body.messages[0].text, /电子送达文书/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      delete globalThis.crypto;
    }
  }
});
