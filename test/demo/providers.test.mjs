import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProvidersServer, signWebhook } from '../../demo/providers.mjs';

async function startProviders(options = {}) {
  const { server, state } = createProvidersServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('providers /healthz responds quickly with ok', async () => {
  const providers = await startProviders();
  try {
    const t0 = Date.now();
    const res = await fetch(`${providers.baseUrl}/healthz`);
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.ok(elapsed < 100, `expected fast /healthz, took ${elapsed}ms`);
  } finally {
    await providers.close();
  }
});

test('providers serve all five hosts via x-forwarded-host with realistic latency', async () => {
  const providers = await startProviders();
  try {
    const t0 = Date.now();
    const prodRes = await fetch(`${providers.baseUrl}/v1/products`, {
      headers: { 'x-forwarded-host': 'api.harvestlink.test' },
    });
    const elapsed = Date.now() - t0;
    assert.equal(prodRes.status, 200);
    assert.ok(elapsed >= 75 && elapsed < 400, `expected 80-250 ms latency, got ${elapsed}ms`);
    const prodBody = await prodRes.json();
    assert.ok(Array.isArray(prodBody.products));
    assert.ok(prodBody.products.some((p) => p.name === 'Heirloom Carrots'));

    const emailRes = await fetch(`${providers.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'api.postbird.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ to: 'maya@example.com', subject: 'Receipt', orderNumber: 'GF-1042' }),
    });
    assert.equal(emailRes.status, 202);
    const emailBody = await emailRes.json();
    assert.match(emailBody.id, /^msg_/);
    assert.equal(providers.state.messages.length, 1);

    const mapRes = await fetch(`${providers.baseUrl}/embed.js`, {
      headers: { 'x-forwarded-host': 'tiles.mapnest.test' },
    });
    assert.equal(mapRes.status, 200);
    assert.equal(mapRes.headers.get('access-control-allow-origin'), '*');
    const mapJs = await mapRes.text();
    assert.ok(mapJs.includes('<svg'), 'embed.js should draw an inline SVG map');

    const pixelRes = await fetch(`${providers.baseUrl}/pixel.js`, {
      headers: { 'x-forwarded-host': 'cdn.statpixel.test' },
    });
    assert.equal(pixelRes.status, 200);
    assert.equal(pixelRes.headers.get('access-control-allow-origin'), '*');
    assert.ok((await pixelRes.text()).includes('StatPixel'));

    const preflightRes = await fetch(`${providers.baseUrl}/collect`, {
      method: 'OPTIONS',
      headers: { 'x-forwarded-host': 'cdn.statpixel.test' },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), '*');

    const collectRes = await fetch(`${providers.baseUrl}/collect`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'cdn.statpixel.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ event: 'page_view', path: '/' }),
    });
    assert.equal(collectRes.status, 200);
    assert.equal(providers.state.events.length, 1);
  } finally {
    await providers.close();
  }
});

test('api.paylane.test honours idempotency-key and charges twice without one', async () => {
  const providers = await startProviders({ minLatencyMs: 0, maxLatencyMs: 0 });
  try {
    const first = await fetch(`${providers.baseUrl}/v1/charges`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'api.paylane.test',
        'content-type': 'application/json',
        'idempotency-key': 'order-key-123',
      },
      body: JSON.stringify({ amountCents: 1130, currency: 'USD', customerName: 'Maya Lin' }),
    });
    assert.equal(first.status, 201);
    const charge1 = await first.json();
    assert.match(charge1.id, /^ch_/);

    const replay = await fetch(`${providers.baseUrl}/v1/charges`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'api.paylane.test',
        'content-type': 'application/json',
        'idempotency-key': 'order-key-123',
      },
      body: JSON.stringify({ amountCents: 1130, currency: 'USD', customerName: 'Maya Lin' }),
    });
    assert.equal(replay.status, 200);
    const charge2 = await replay.json();
    assert.deepEqual(charge2, charge1);
    assert.equal(providers.state.charges.length, 1);

    const noKey1 = await fetch(`${providers.baseUrl}/v1/charges`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'api.paylane.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ amountCents: 1130, currency: 'USD' }),
    });
    const noKey2 = await fetch(`${providers.baseUrl}/v1/charges`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'api.paylane.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ amountCents: 1130, currency: 'USD' }),
    });
    const cA = await noKey1.json();
    const cB = await noKey2.json();
    assert.notEqual(cA.id, cB.id);
    assert.equal(providers.state.charges.length, 3);
  } finally {
    await providers.close();
  }
});

function charge(baseUrl, { key, body } = {}) {
  return fetch(`${baseUrl}/v1/charges`, {
    method: 'POST',
    headers: {
      'x-forwarded-host': 'api.paylane.test',
      'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: JSON.stringify(body ?? { amountCents: 1130, currency: 'USD' }),
  });
}

test('api.paylane.test refuses a charge without a sensible amount', async () => {
  const providers = await startProviders({ minLatencyMs: 0, maxLatencyMs: 0 });
  try {
    for (const amountCents of [0, -5, 12.5, 'abc', null]) {
      const res = await charge(providers.baseUrl, { body: { amountCents } });
      assert.equal(res.status, 400, `amountCents ${amountCents}`);
    }
    assert.equal(providers.state.charges.length, 0);
  } finally {
    await providers.close();
  }
});

test('api.paylane.test sends one signed webhook per charge, to loopback only', async () => {
  const received = [];
  const hook = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ signature: req.headers['paylane-signature'], body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200).end('{}');
    });
  });
  await new Promise((resolve) => hook.listen(0, '127.0.0.1', resolve));
  const webhookUrl = `http://127.0.0.1:${hook.address().port}/hook`;
  const providers = await startProviders({ minLatencyMs: 0, maxLatencyMs: 0, webhookDelayMs: 10, webhookSecret: 'whsec_test' });
  try {
    const body = { amountCents: 640, metadata: { checkoutKey: 'gf_abc' }, webhookUrl };
    const first = await (await charge(providers.baseUrl, { key: 'k-1', body })).json();
    await charge(providers.baseUrl, { key: 'k-1', body }); // replay: no new charge, no new webhook
    await charge(providers.baseUrl, { body: { amountCents: 640, webhookUrl: 'http://example.com/steal' } });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(received.length, 1);
    const event = JSON.parse(received[0].body);
    assert.equal(event.type, 'charge.succeeded');
    assert.equal(event.data.id, first.id);
    assert.deepEqual(event.data.metadata, { checkoutKey: 'gf_abc' });
    assert.equal(received[0].signature, signWebhook(received[0].body, 'whsec_test'));
    assert.equal(providers.state.webhooks.length, 1);
    assert.equal(providers.state.webhooks[0].status, 200);
  } finally {
    await providers.close();
    await new Promise((resolve) => hook.close(resolve));
  }
});

test('api.postbird.test sends a message once per idempotency-key', async () => {
  const providers = await startProviders({ minLatencyMs: 0, maxLatencyMs: 0 });
  try {
    const send = (key) =>
      fetch(`${providers.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'x-forwarded-host': 'api.postbird.test',
          'content-type': 'application/json',
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: JSON.stringify({ to: 'maya@example.com', subject: 'Receipt', orderNumber: 'GF-1042' }),
      }).then((r) => r.json());
    const a = await send('receipt-GF-1042');
    const b = await send('receipt-GF-1042');
    assert.equal(a.id, b.id);
    assert.equal(providers.state.messages.length, 1);
    await send(null);
    await send(null);
    assert.equal(providers.state.messages.length, 3);
  } finally {
    await providers.close();
  }
});

test('providers answer unknown hosts and paths with a JSON 404', async () => {
  const providers = await startProviders({ minLatencyMs: 0, maxLatencyMs: 0 });
  try {
    const res = await fetch(`${providers.baseUrl}/v1/products`, { headers: { 'x-forwarded-host': 'api.paylane.test' } });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'not_found');
  } finally {
    await providers.close();
  }
});
