// Proxy mechanics: loopback passthrough, key/bodyHash, privacy, keep-alive kills, streaming,
// upgrades, TLS rejection, plain HTTP inside CONNECT, prompt close().
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { createProxy, redactPath } from '../../src/proxy/index.mjs';
import { testCA, startUpstream, viaHttp, viaHttps, recorder, waitFor, tunnel, sleep } from './helpers.mjs';

let ca, plain, secure;
before(async () => {
  ca = await testCA();
  plain = await startUpstream();
  secure = await startUpstream({ secure: true, ca });
});
after(async () => {
  await Promise.all([plain.close(), secure.close()]);
});

async function setup(extra = {}) {
  const rec = recorder();
  const proxy = await createProxy({
    ca,
    upstreams: { 'api.plain.test': plain.url, 'api.secure.test': secure.url },
    onRequest: rec.onRequest,
    ...extra,
  });
  plain.hits.length = 0;
  secure.hits.length = 0;
  return { proxy, rec };
}

const sha = (v, n) => crypto.createHash('sha256').update(v).digest('hex').slice(0, n);

/** Read one raw HTTP/1.1 response off a socket (keeps the socket open). */
function readResponse(sock) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d;
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const head = buf.slice(0, i);
      const done = /transfer-encoding: chunked/i.test(head)
        ? buf.endsWith('\r\n0\r\n\r\n')
        : buf.length >= i + 4 + Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
      if (done) { sock.off('data', onData); resolve(buf); }
    };
    sock.on('data', onData);
    sock.once('error', reject);
  });
}

test('loopback destinations pass through untouched and unrecorded (absolute URI and CONNECT)', async () => {
  const { proxy, rec } = await setup();
  try {
    proxy.setFault('127.0.0.1', 'down');
    proxy.setFault('localhost', 'down');
    const a = await viaHttp(proxy.serverUrl, `${plain.url}/echo?x=1`);
    assert.equal(a.status, 200);
    assert.equal(JSON.parse(a.body).xfh, null);
    const b = await viaHttp(proxy.serverUrl, `http://localhost:${plain.port}/echo`);
    assert.equal(b.status, 200);
    // CONNECT to a loopback https server: plain TCP tunnel, the server's own cert
    const c = await viaHttps(proxy.serverUrl, `https://127.0.0.1:${secure.port}/echo`, { ca: ca.cert });
    assert.equal(c.status, 200);
    await sleep(50);
    assert.equal(rec.calls.length, 0);
  } finally { await proxy.close(); }
});

test('key and bodyHash: idempotency header, JSON body fields, custom header list; nothing secret stored', async () => {
  const { proxy, rec } = await setup({ idempotencyHeaders: ['Idempotency-Key', 'x-my-key'] });
  try {
    const send = (opts) => viaHttps(proxy.serverUrl, 'https://api.secure.test/pay?token=QUERYSECRET', { ca: ca.cert, method: 'POST', ...opts });
    await send({ headers: { 'Idempotency-Key': 'HDRSECRET-1', authorization: 'Bearer AUTHSECRET' }, body: 'plain body BODYSECRET' });
    await send({ headers: { 'x-my-key': 'HDRSECRET-2' }, body: '' });
    await send({ headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idempotency_key: 'BODYKEY-1', card: 'CARDSECRET' }) });
    await send({ body: JSON.stringify({ idempotencyKey: 'BODYKEY-2' }) });
    await send({ headers: { 'content-type': 'application/json' }, body: '[1,2]' });
    await send({ headers: { 'content-type': 'application/json' }, body: '{not json' });
    await viaHttp(proxy.serverUrl, 'http://api.plain.test/get?session=QUERYSECRET');
    await waitFor(() => rec.final.length === 7);
    const e = [...rec.final].sort((x, y) => Number(x.id.slice(1)) - Number(y.id.slice(1)));
    assert.equal(e[0].key, sha('HDRSECRET-1', 12));
    assert.equal(e[0].bodyHash, sha('plain body BODYSECRET', 16));
    assert.equal(e[1].key, sha('HDRSECRET-2', 12));
    assert.equal(e[1].bodyHash, null, 'empty body has no hash');
    assert.equal(e[2].key, sha('BODYKEY-1', 12));
    assert.equal(e[3].key, sha('BODYKEY-2', 12), 'camelCase field, no content-type needed');
    assert.equal(e[4].key, null);
    assert.equal(e[5].key, null);
    assert.ok(e[5].bodyHash);
    assert.equal(e[6].key, null);
    assert.equal(e[6].bodyHash, null);
    for (const x of e) assert.doesNotMatch(x.path, /\?/);
    const dump = JSON.stringify(rec.calls);
    for (const s of ['QUERYSECRET', 'HDRSECRET', 'AUTHSECRET', 'BODYSECRET', 'BODYKEY', 'CARDSECRET', 'token=', 'Bearer']) {
      assert.ok(!dump.includes(s), `${s} must not be stored`);
    }
    assert.equal(secure.hits.length, 6);
    assert.equal(secure.hits[0].url, '/pay?token=QUERYSECRET', 'the upstream still gets the full request');
  } finally { await proxy.close(); }
});

test('tokens carried in the path are not stored; the same endpoint still reads the same', async () => {
  const { proxy, rec } = await setup();
  const TG = 'bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const SLACK = 'ZzbvGa2aBjdTj9N6WuHDgfWX';
  try {
    await viaHttps(proxy.serverUrl, `https://api.secure.test/${TG}/sendMessage`, { ca: ca.cert, method: 'POST', body: '{}' });
    await viaHttps(proxy.serverUrl, `https://api.secure.test/${TG}/sendMessage`, { ca: ca.cert, method: 'POST', body: '{}' });
    await viaHttp(proxy.serverUrl, `http://api.plain.test/services/T0A1B2C3D/B0A1B2C3D/${SLACK}`, { method: 'POST', body: '{}' });
    await waitFor(() => rec.final.length === 3);
    const e = [...rec.final].sort((x, y) => Number(x.id.slice(1)) - Number(y.id.slice(1)));
    assert.match(e[0].path, /^\/:secret-[0-9a-f]{6}\/sendMessage$/);
    assert.equal(e[1].path, e[0].path, 'deterministic, so a duplicate write is still visible');
    assert.match(e[2].path, /^\/services\/T0A1B2C3D\/B0A1B2C3D\/:secret-[0-9a-f]{6}$/);
    const dump = JSON.stringify(rec.calls);
    for (const x of [TG, 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', SLACK]) assert.ok(!dump.includes(x), `${x} must not be stored`);
    assert.equal(secure.hits[0].url, `/${TG}/sendMessage`, 'the upstream still gets the real path');
    assert.equal(plain.hits[0].url, `/services/T0A1B2C3D/B0A1B2C3D/${SLACK}`);
  } finally { await proxy.close(); }
  for (const keep of ['/v1/charges', '/v1/orders/1234567890123456/items', '/blog/top-10-tips-for-2024-travel-in-europe-and-asia', '/assets/main.4f3a9b2c1d8e.js', '/getUserProfileSettingsForAccount', '/2026-12-22/report', '']) {
    assert.equal(redactPath(keep), keep);
  }
  assert.notEqual(redactPath('/k/sk_test_51Hx9aZ2eZvKYlo2C0aBcDeFg'), redactPath('/k/sk_test_51Hx9aZ2eZvKYlo2C0aBcDeFh'), 'different secrets stay apart');
});

test('setFault destroys an open keep-alive socket to that host (plain HTTP)', async () => {
  const { proxy } = await setup();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const r = await viaHttp(proxy.serverUrl, 'http://api.plain.test/echo', { agent, headers: { connection: 'keep-alive' } });
    assert.equal(r.status, 200);
    const pooled = Object.values(agent.freeSockets).flat();
    assert.equal(pooled.length, 1, 'socket kept alive in the pool');
    const closed = new Promise((res) => pooled[0].once('close', res));
    proxy.setFault('api.plain.test', 'error');
    await closed;
    const again = await viaHttp(proxy.serverUrl, 'http://api.plain.test/echo', { agent });
    assert.equal(again.status, 503);
  } finally { agent.destroy(); await proxy.close(); }
});

test('setFault destroys an open keep-alive TLS connection (HTTPS)', async () => {
  const { proxy, rec } = await setup();
  try {
    const raw = await tunnel(proxy.serverUrl, 'api.secure.test:443');
    const sock = tls.connect({ socket: raw, servername: 'api.secure.test', ca: [ca.cert] });
    await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
    sock.on('error', () => {});
    for (let i = 0; i < 2; i++) {
      sock.write('GET /echo HTTP/1.1\r\nHost: api.secure.test\r\n\r\n');
      assert.match(await readResponse(sock), /^HTTP\/1\.1 200/);
    }
    const closed = new Promise((r) => sock.once('close', r));
    proxy.setFault('api.secure.test', 'hang');
    await closed;
    await waitFor(() => rec.final.length === 2);
    assert.equal(rec.final.length, 2, 'two requests on one connection, two entries');
  } finally { await proxy.close(); }
});

for (const mode of ['http', 'https']) {
  test(`${mode}: streaming responses pass through unbuffered`, async () => {
    const { proxy } = await setup();
    try {
      const t0 = Date.now();
      const firstAt = await new Promise((resolve, reject) => {
        const onRes = (res) => {
          res.once('data', () => resolve(Date.now() - t0));
          res.resume();
        };
        if (mode === 'http') {
          const req = http.request({ host: '127.0.0.1', port: new URL(proxy.serverUrl).port, path: 'http://api.plain.test/sse', headers: { host: 'api.plain.test' } });
          req.on('response', onRes).on('error', reject).end();
        } else {
          tunnel(proxy.serverUrl, 'api.secure.test:443').then((raw) => {
            const s = tls.connect({ socket: raw, servername: 'api.secure.test', ca: [ca.cert] });
            s.on('error', reject);
            s.write('GET /sse HTTP/1.1\r\nHost: api.secure.test\r\nConnection: close\r\n\r\n');
            let buf = '';
            s.on('data', (d) => { buf += d; if (buf.includes('data: one')) resolve(Date.now() - t0); });
          }, reject);
        }
      });
      assert.ok(firstAt < 250, `first event after ${firstAt} ms (second is sent at 300 ms)`);
    } finally { await proxy.close(); }
  });
}

test('plain HTTP inside a CONNECT tunnel (Node env proxy does this for http:// URLs)', async () => {
  const { proxy, rec } = await setup();
  try {
    const sock = await tunnel(proxy.serverUrl, 'api.plain.test:80');
    sock.write('POST /orders?x=1 HTTP/1.1\r\nHost: api.plain.test\r\nContent-Length: 2\r\n\r\nhi');
    const res = await readResponse(sock);
    assert.match(res, /^HTTP\/1\.1 200/);
    assert.match(res, /"url":"\/orders\?x=1"/);
    sock.destroy();
    await waitFor(() => rec.final.length === 1);
    assert.deepEqual([rec.final[0].method, rec.final[0].host, rec.final[0].path, rec.final[0].status], ['POST', 'api.plain.test', '/orders', 200]);
  } finally { await proxy.close(); }
});

test('a client that rejects our certificate is recorded as tls-rejected', async () => {
  const { proxy, rec } = await setup();
  try {
    await assert.rejects(viaHttps(proxy.serverUrl, 'https://api.secure.test/echo', {}), /self-signed|unable to (get|verify)|certificate/i);
    await waitFor(() => rec.final.length === 1);
    const [e] = rec.final;
    assert.equal(e.method, 'CONNECT');
    assert.equal(e.host, 'api.secure.test');
    assert.equal(e.note, 'tls-rejected');
  } finally { await proxy.close(); }
});

test('an unreachable upstream resets the client and is noted', async () => {
  const dead = await startUpstream();
  const deadUrl = dead.url;
  await dead.close();
  const { proxy, rec } = await setup({ upstreams: { 'gone.test': deadUrl } });
  try {
    await assert.rejects(viaHttp(proxy.serverUrl, 'http://gone.test/x'));
    await waitFor(() => rec.final.length === 1);
    assert.equal(rec.final[0].note, 'upstream-error:ECONNREFUSED');
    assert.equal(rec.final[0].delivered, false);
  } finally { await proxy.close(); }
});

test('upstream 4xx/5xx is passed through and not counted as delivered', async () => {
  const { proxy, rec } = await setup();
  try {
    assert.equal((await viaHttp(proxy.serverUrl, 'http://api.plain.test/status/500')).status, 500);
    assert.equal((await viaHttp(proxy.serverUrl, 'http://api.plain.test/status/302')).status, 302);
    await waitFor(() => rec.final.length === 2);
    assert.deepEqual(rec.final.map((e) => [e.status, e.delivered]), [[500, false], [302, true]]);
  } finally { await proxy.close(); }
});

for (const mode of ['ws', 'wss']) {
  test(`${mode}: upgrade passes through and is recorded`, async () => {
    const { proxy, rec } = await setup();
    try {
      let sock, head;
      if (mode === 'ws') {
        ({ sock, head } = await new Promise((resolve, reject) => {
          const req = http.request({
            host: '127.0.0.1', port: new URL(proxy.serverUrl).port, path: 'http://api.plain.test/live?t=1',
            headers: { host: 'api.plain.test', connection: 'Upgrade', upgrade: 'echo' },
          });
          req.on('upgrade', (res, s, h) => resolve({ sock: s, head: h, status: res.statusCode }));
          req.on('error', reject);
          req.end();
        }));
      } else {
        const raw = await tunnel(proxy.serverUrl, 'api.secure.test:443');
        sock = tls.connect({ socket: raw, servername: 'api.secure.test', ca: [ca.cert] });
        await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
        sock.write('GET /live?t=1 HTTP/1.1\r\nHost: api.secure.test\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
        const hdr = await new Promise((r) => { let b = ''; const on = (d) => { b += d; if (b.includes('\r\n\r\n')) { sock.off('data', on); r(b); } }; sock.on('data', on); });
        assert.match(hdr, /^HTTP\/1\.1 101/);
        head = Buffer.alloc(0);
      }
      assert.equal(head.length, 0);
      sock.write('ping');
      const echoed = await new Promise((r) => sock.once('data', (d) => r(String(d))));
      assert.equal(echoed, 'ping');
      const up = (mode === 'ws' ? plain : secure).hits.find((h) => h.upgrade);
      assert.equal(up.url, '/live?t=1');
      sock.destroy();
      await waitFor(() => rec.final.length === 1);
      assert.deepEqual([rec.final[0].method, rec.final[0].path, rec.final[0].status, rec.final[0].delivered], ['GET', '/live', 101, true]);
    } finally { await proxy.close(); }
  });
}

test('close() resolves promptly with hung requests on both listeners and drops them', async () => {
  const { proxy, rec } = await setup();
  proxy.setFault('api.plain.test', 'hang');
  proxy.setFault('api.secure.test', 'hang');
  const pending = [
    viaHttp(proxy.serverUrl, 'http://api.plain.test/a'),
    viaHttp(proxy.browserUrl, 'http://api.plain.test/b'),
    viaHttps(proxy.serverUrl, 'https://api.secure.test/c', { ca: ca.cert }),
    viaHttps(proxy.browserUrl, 'https://api.secure.test/d', { ca: ca.cert }),
  ].map((p) => p.then(() => 'answered', () => 'dropped'));
  await waitFor(() => rec.calls.length === 4, 3000);
  // a raw tunnel that never speaks, and an idle keep-alive connection
  const idle = await tunnel(proxy.serverUrl, 'api.other.test:443');
  idle.on('error', () => {});
  const t0 = Date.now();
  await proxy.close();
  const took = Date.now() - t0;
  assert.ok(took < 600, `close took ${took} ms`);
  assert.deepEqual(await Promise.all(pending), ['dropped', 'dropped', 'dropped', 'dropped']);
  await waitFor(() => idle.destroyed);
  assert.equal(idle.destroyed, true);
  await proxy.close(); // idempotent
});

test('without a CA, HTTPS is tunnelled opaquely and still recorded', async () => {
  const { proxy, rec } = await setup({ ca: undefined });
  try {
    // the upstream's own cert (ours) is what the client sees: no interception
    const r = await viaHttps(proxy.serverUrl, 'https://api.secure.test/echo', { ca: ca.cert, rejectUnauthorized: false });
    assert.equal(r.status, 200);
    await waitFor(() => rec.final.length === 1);
    assert.deepEqual([rec.final[0].method, rec.final[0].host, rec.final[0].delivered], ['CONNECT', 'api.secure.test', true]);
  } finally { await proxy.close(); }
});

test('write guard: an Upgrade header does not carry a POST past it', async () => {
  const { proxy, rec } = await setup({ upstreams: {}, allowWrites: [] });
  try {
    const u = new URL(proxy.serverUrl);
    const status = await new Promise((resolve, reject) => {
      const r = http.request({ host: u.hostname, port: u.port, method: 'POST', path: 'http://api.real.test/v1/charges', agent: false,
        headers: { host: 'api.real.test', connection: 'Upgrade', upgrade: 'echo' } });
      r.on('response', (res) => { res.resume(); resolve(res.statusCode); });
      r.on('upgrade', () => reject(new Error('went through')));
      r.on('error', reject); r.end();
    });
    assert.equal(status, 403);
    assert.ok(rec.all.some((e) => e.blocked && e.method === 'POST'));
  } finally { await proxy.close(); }
});
