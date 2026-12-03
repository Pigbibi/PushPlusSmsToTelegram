import test from 'node:test';
import assert from 'node:assert/strict';

import relay from '../pages-relay/dist/_worker.js';

test('Pages relay fails closed when WORKER_ORIGIN is missing', async () => {
  const request = new Request('https://relay.example/pushplus/webhook/test-token', {
    method: 'POST',
    body: '{}',
  });

  const response = await relay.fetch(request, { RELAY_TOKEN: 'test-token' });

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { code: 503, msg: 'relay not configured' });
});

test('Pages relay forwards only to the configured Worker origin', async () => {
  const originalFetch = globalThis.fetch;
  let target;
  globalThis.fetch = async request => {
    target = new URL(request instanceof Request ? request.url : request);
    return new Response('{"code":200}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const request = new Request('https://relay.example/pushplus/webhook/test-token', {
      method: 'POST',
      body: '{}',
    });
    const response = await relay.fetch(request, {
      RELAY_TOKEN: 'test-token',
      WORKER_ORIGIN: 'https://worker.example',
    });

    assert.equal(response.status, 200);
    assert.equal(target.origin, 'https://worker.example');
    assert.equal(target.pathname, '/pushplus/webhook/test-token');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
