// Every fault through plain HTTP proxying and through HTTPS (CONNECT + MITM), plus the write guard.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createProxy } from '../../src/proxy/index.mjs';
import { ERROR_BODY, LIMIT_BODY, BLOCKED_BODY, GARBAGE_BODY } from '../../src/proxy/faults.mjs';
import { testCA, startUpstream, viaHttp, viaHttps, recorder, waitFor, tunnel } from './helpers.mjs';

let ca, plain, secure, direct;
before(async () => {
  ca = await testCA();
  plain = await startUpstream();
  secure = await startUpstream({ secure: true, ca });
  direct = await startUpstream({ host: '127.0.0.2' }); // not loopback per the contract, not rerouted
});
after(async () => {
  await Promise.all([plain.close(), secure.close(), direct.close()]);
});

async function setup(extra = {}) {
  const rec = recorder();
  const proxy = await createProxy({
    ca,
    upstreams: { 'api.plain.test': plain.url, 'api.secure.test': secure.url },
    allowWrites: ['127.0.0.2'],
    onRequest: rec.onRequest,
    ...extra,
  });
  plain.hits.length = 0;
  secure.hits.length = 0;
  direct.hits.length = 0;
  return { proxy, rec };
}

/** The two ways an app reaches a host: plain HTTP proxying, and HTTPS through CONNECT. */
const MODES = [
  { name: 'http', host: 'api.plain.test', url: 'http://api.plain.test', hits: () => plain.hits, req: (p, path, o) => viaHttp(p, `http://api.plain.test${path}`, o) },
  { name: 'https', host: 'api.secure.test', url: 'https://api.secure.test', hits: () => secure.hits, req: (p, path, o) => viaHttps(p, `https://api.secure.test${path}`, { ca: ca.cert, ...o }) },
];

const finalOf = (rec, host) => rec.final.filter((e) => e.host === host);

for (const m of MODES) {
  test(`${m.name}: no fault forwards, reroutes and records one entry`, async () => {
    const { proxy, rec } = await setup();
    try {
      const r = await m.req(proxy.serverUrl, '/echo?token=abc');
      assert.equal(r.status, 200);
      const body = JSON.parse(r.body);
      assert.equal(body.url, '/echo?token=abc', 'query reaches the upstream');
      assert.match(body.xfh, new RegExp(`^${m.host.replace(/\./g, '\\.')}(:\\d+)?$`), 'original host kept in x-forwarded-host');
      assert.deepEqual(r.headers['set-cookie'], ['a=1', 'b=2'], 'repeated headers survive');
      await waitFor(() => rec.final.length === 1);
      const [e] = rec.final;
      assert.equal(e.source, 'server');
      assert.equal(e.method, 'GET');
      assert.equal(e.host, m.host);
      assert.equal(e.path, '/echo', 'no query string in the entry');
      assert.equal(e.status, 200);
      assert.equal(e.delivered, true);
      assert.equal(e.faulted, null);
      assert.equal(e.blocked, false);
      assert.equal(typeof e.durationMs, 'number');
      assert.equal(rec.calls.length, 2, 'emitted at start and on completion');
      assert.equal(rec.calls[0].durationMs, null);
      assert.equal(rec.calls[0].id, rec.calls[1].id);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: down refuses the connection`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'down');
      assert.equal(proxy.getFault(m.host), 'down');
      await assert.rejects(m.req(proxy.serverUrl, '/echo'));
      await waitFor(() => rec.final.length === 1);
      const [e] = rec.final;
      assert.equal(e.faulted, 'down');
      assert.equal(e.delivered, false);
      assert.equal(e.status, null);
      if (m.name === 'https') {
        assert.equal(e.method, 'CONNECT');
        assert.equal(e.path, '');
      } else {
        assert.equal(e.method, 'GET');
        assert.equal(e.path, '/echo');
      }
      assert.equal(m.hits().length, 0);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: hang accepts, records the real request and never answers`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'hang');
      const t0 = Date.now();
      await assert.rejects(m.req(proxy.serverUrl, '/charge?x=1', { method: 'POST', body: '{}', timeout: 400 }), { code: 'TIMEOUT' });
      assert.ok(Date.now() - t0 >= 380);
      await waitFor(() => rec.final.length === 1);
      const [e] = rec.final;
      assert.equal(e.method, 'POST', 'hang inside TLS still sees the real method');
      assert.equal(e.path, '/charge');
      assert.equal(e.faulted, 'hang');
      assert.equal(e.status, null);
      assert.equal(e.note, 'hung');
      assert.equal(m.hits().length, 0, 'never reaches the upstream');
    } finally { await proxy.close(); }
  });

  test(`${m.name}: error answers 503 with the JSON body`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'error');
      const r = await m.req(proxy.serverUrl, '/echo');
      assert.equal(r.status, 503);
      assert.equal(r.body, ERROR_BODY);
      assert.match(r.headers['content-type'], /application\/json/);
      await waitFor(() => rec.final.length === 1);
      assert.equal(rec.final[0].status, 503);
      assert.equal(rec.final[0].faulted, 'error');
      assert.equal(rec.final[0].delivered, false);
      assert.equal(m.hits().length, 0);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: garbage says 200 JSON but sends an HTML page`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'garbage');
      const r = await m.req(proxy.serverUrl, '/echo');
      assert.equal(r.status, 200);
      assert.match(r.headers['content-type'], /application\/json/);
      assert.equal(r.body, GARBAGE_BODY);
      assert.throws(() => JSON.parse(r.body));
      await waitFor(() => rec.final.length === 1);
      assert.equal(rec.final[0].faulted, 'garbage');
      assert.equal(m.hits().length, 0);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: limit answers 429 with retry-after`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'limit');
      const r = await m.req(proxy.serverUrl, '/echo');
      assert.equal(r.status, 429);
      assert.equal(r.headers['retry-after'], '30');
      assert.equal(r.body, LIMIT_BODY);
      await waitFor(() => rec.final.length === 1);
      assert.equal(rec.final[0].status, 429);
      assert.equal(m.hits().length, 0);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: ghost delivers upstream, reads the whole reply, then drops the client`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'ghost');
      await assert.rejects(m.req(proxy.serverUrl, '/orders', { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } }));
      await waitFor(() => rec.final.length === 1);
      const [e] = rec.final;
      assert.equal(m.hits().length, 1, 'request went through');
      assert.equal(m.hits()[0].body, '{"a":1}');
      assert.equal(e.method, 'POST');
      assert.equal(e.status, 200);
      assert.equal(e.delivered, true);
      assert.equal(e.faulted, 'ghost');
      assert.equal(e.note, 'reply-dropped');
    } finally { await proxy.close(); }
  });

  test(`${m.name}: ghost waits for a streaming reply to finish before dropping`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'ghost');
      const t0 = Date.now();
      await assert.rejects(m.req(proxy.serverUrl, '/sse'));
      assert.ok(Date.now() - t0 >= 280, 'dropped only after the upstream finished');
      await waitFor(() => rec.final.length === 1);
      assert.equal(rec.final[0].delivered, true);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: slow answers for real after slowMs`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'slow', { slowMs: 400 });
      const t0 = Date.now();
      const r = await m.req(proxy.serverUrl, '/echo');
      const took = Date.now() - t0;
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body).ok, true);
      assert.ok(took >= 380, `took ${took} ms`);
      await waitFor(() => rec.final.length === 1);
      assert.equal(rec.final[0].faulted, 'slow');
      assert.equal(rec.final[0].delivered, true);
      assert.equal(m.hits().length, 1);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: clearFault restores normal service, faults apply to the browser listener too`, async () => {
    const { proxy, rec } = await setup();
    try {
      proxy.setFault(m.host, 'error');
      assert.equal((await m.req(proxy.browserUrl, '/echo')).status, 503);
      proxy.clearFault(m.host);
      assert.equal(proxy.getFault(m.host), null);
      assert.equal((await m.req(proxy.browserUrl, '/echo')).status, 200);
      await waitFor(() => rec.final.length === 2);
      assert.deepEqual(rec.final.map((e) => [e.source, e.faulted, e.status]), [['browser', 'error', 503], ['browser', null, 200]]);
    } finally { await proxy.close(); }
  });

  test(`${m.name}: write guard blocks unvouched writes before any upstream contact, even with ghost/slow`, async () => {
    const { proxy, rec } = await setup();
    const unvouched = m.name === 'http' ? 'http://pay.unvouched.test' : 'https://pay.unvouched.test';
    const send = (method, o = {}) => (m.name === 'http'
      ? viaHttp(proxy.serverUrl, `${unvouched}/charge`, { method, body: '{"amount":5}', ...o })
      : viaHttps(proxy.serverUrl, `${unvouched}/charge`, { method, body: '{"amount":5}', ca: ca.cert, ...o }));
    try {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const r = await send(method);
        assert.equal(r.status, 403, method);
        assert.equal(r.body, BLOCKED_BODY);
      }
      for (const f of ['ghost', 'slow']) {
        proxy.setFault('pay.unvouched.test', f, { slowMs: 2000 });
        const t0 = Date.now();
        const r = await send('POST');
        assert.equal(r.status, 403, `guard applies with ${f}`);
        assert.ok(Date.now() - t0 < 1000, `${f} did not delay the guard`);
      }
      await waitFor(() => rec.final.length === 6);
      assert.ok(rec.final.every((e) => e.blocked && e.status === 403 && !e.delivered));
      assert.deepEqual(rec.final.slice(4).map((e) => e.faulted), ['ghost', 'slow']);

      // local faults may answer first
      proxy.setFault('pay.unvouched.test', 'error');
      assert.equal((await send('POST')).status, 503);
      proxy.setFault('pay.unvouched.test', 'limit');
      assert.equal((await send('POST')).status, 429);

      // reads to an unvouched host are not blocked (they fail at DNS here: no internet)
      proxy.clearFault('pay.unvouched.test');
      await assert.rejects(send('GET', { body: undefined }));
      await waitFor(() => rec.final.length === 9);
      assert.equal(rec.final[8].blocked, false);
      assert.match(rec.final[8].note, /^upstream-error:/);

      // a rerouted host may receive writes
      const ok = await m.req(proxy.serverUrl, '/orders', { method: 'POST', body: 'x' });
      assert.equal(ok.status, 200);
      assert.equal(m.hits().length, 1);
    } finally { await proxy.close(); }
  });
}

test('allowWrites (exact and glob) lets writes reach a real, non-rerouted host', async () => {
  const { proxy, rec } = await setup({ allowWrites: ['127.0.0.2', '*.vouched.test'] });
  try {
    const r = await viaHttp(proxy.serverUrl, `${direct.url}/orders?q=1`, { method: 'POST', body: 'hi' });
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.host, `127.0.0.2:${direct.port}`, 'Host header untouched');
    assert.equal(body.xfh, null, 'no x-forwarded-host when not rerouted');
    assert.equal(direct.hits.length, 1);
    await waitFor(() => rec.final.length === 1);
    assert.equal(rec.final[0].host, '127.0.0.2');
    // glob matches subdomains, not the apex
    const blocked = await viaHttp(proxy.serverUrl, 'http://vouched.test/x', { method: 'POST', body: 'x' });
    assert.equal(blocked.status, 403);
    await assert.rejects(viaHttp(proxy.serverUrl, 'http://pay.vouched.test/x', { method: 'POST', body: 'x' })); // allowed, then DNS fails
  } finally { await proxy.close(); }
});

test('down set while an HTTPS tunnel is open kills it; next CONNECT is refused', async () => {
  const { proxy, rec } = await setup();
  try {
    const sock = await tunnel(proxy.serverUrl, 'api.secure.test:443');
    const closed = new Promise((r) => sock.once('close', r));
    sock.on('error', () => {});
    proxy.setFault('api.secure.test', 'down');
    await closed;
    await assert.rejects(tunnel(proxy.serverUrl, 'api.secure.test:443'));
    await waitFor(() => rec.final.some((e) => e.method === 'CONNECT'));
    assert.equal(rec.final.filter((e) => e.note === 'tls-rejected').length, 0, 'our own kill is not a client rejection');
  } finally { await proxy.close(); }
});

test('setFault rejects unknown faults', async () => {
  const { proxy } = await setup();
  try {
    assert.throws(() => proxy.setFault('a.test', 'explode'), /Unknown fault/);
  } finally { await proxy.close(); }
});
