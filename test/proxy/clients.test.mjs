// Real clients through the proxy: a Node child using fetch with proxyEnv, curl, Python (httpx and
// urllib, strict X.509 verification), and headless Chromium via browserUrl. No internet: every
// host is rerouted to a local upstream or blocked by the write guard before any lookup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createProxy } from '../../src/proxy/index.mjs';
import { proxyEnv } from '../../src/proxy/env.mjs';
import { testCA, startUpstream, recorder, waitFor } from './helpers.mjs';

// Any Python with httpx installed; set DEADFRESH_TEST_PYTHON to point at one in a virtualenv.
const PYTHON = process.env.DEADFRESH_TEST_PYTHON || 'python3';
const hasPython = spawnSync(PYTHON, ['-c', 'import httpx'], { stdio: 'ignore' }).status === 0;
const hasCurl = spawnSync('curl', ['--version'], { stdio: 'ignore' }).status === 0;

let ca, plain, secure;
before(async () => {
  ca = await testCA();
  plain = await startUpstream();
  secure = await startUpstream({ secure: true, ca });
});
after(async () => {
  await Promise.all([plain.close(), secure.close()]);
});

async function setup() {
  const rec = recorder();
  const proxy = await createProxy({
    ca,
    upstreams: { 'api.plain.test': plain.url, 'api.secure.test': secure.url },
    onRequest: rec.onRequest,
  });
  plain.hits.length = 0;
  secure.hits.length = 0;
  return { proxy, rec };
}

/** Child env: our proxy env on top of a clean copy of ours (no inherited proxy settings). */
function childEnv(proxyUrl) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(https?|no|all)_proxy$/i.test(k) || k === 'NODE_OPTIONS' || k.startsWith('NODE_TEST')) delete env[k];
  return { ...env, ...proxyEnv(proxyUrl, ca) };
}

function run(cmd, args, env, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} timed out\n${err}`)); }, timeoutMs);
    p.on('exit', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

const NODE_CHILD = `
(async () => {
  const out = [];
  for (const [method, url] of JSON.parse(process.argv[1])) {
    try {
      const r = await fetch(url, method === 'GET' ? {} : { method, body: '{"a":1}', headers: { 'content-type': 'application/json' } });
      out.push([r.status, await r.text()]);
    } catch (e) { out.push(['ERR', String(e.cause?.code || e.message)]); }
  }
  console.log(JSON.stringify(out));
})();`;

test('Node child: fetch with NODE_USE_ENV_PROXY + NODE_EXTRA_CA_CERTS (http, https, guard, down, loopback bypass)', async () => {
  const { proxy, rec } = await setup();
  try {
    proxy.setFault('api.down.test', 'down');
    const urls = [
      ['GET', 'http://api.plain.test/echo?q=1'],
      ['GET', 'https://api.secure.test/echo?q=1'],
      ['POST', 'https://api.secure.test/orders'],
      ['POST', 'https://pay.unvouched.test/charge'],
      ['POST', 'http://pay.unvouched.test/charge'],
      ['GET', 'https://api.down.test/x'],
      ['GET', `${plain.url}/echo`],
    ];
    const r = await run(process.execPath, ['-e', NODE_CHILD, JSON.stringify(urls)], childEnv(proxy.serverUrl));
    assert.equal(r.code, 0, r.err);
    const res = JSON.parse(r.out);
    assert.equal(res[0][0], 200, JSON.stringify(res[0]));
    assert.equal(JSON.parse(res[0][1]).xfh, 'api.plain.test');
    assert.equal(res[1][0], 200, JSON.stringify(res[1]));
    assert.equal(JSON.parse(res[1][1]).url, '/echo?q=1');
    assert.equal(res[2][0], 200);
    assert.equal(res[3][0], 403);
    assert.equal(res[4][0], 403);
    assert.equal(res[5][0], 'ERR');
    assert.equal(res[6][0], 200, 'loopback goes direct');
    await waitFor(() => rec.final.length === 6);
    const got = rec.final.map((e) => [e.source, e.method, e.host, e.path, e.status, e.blocked]).sort();
    assert.deepEqual(got, [
      ['server', 'CONNECT', 'api.down.test', '', null, false],
      ['server', 'GET', 'api.plain.test', '/echo', 200, false],
      ['server', 'GET', 'api.secure.test', '/echo', 200, false],
      ['server', 'POST', 'api.secure.test', '/orders', 200, false],
      ['server', 'POST', 'pay.unvouched.test', '/charge', 403, true],
      ['server', 'POST', 'pay.unvouched.test', '/charge', 403, true],
    ]);
    assert.equal(secure.hits.length, 2);
  } finally { await proxy.close(); }
});

test('curl child: env proxy + CURL_CA_BUNDLE (http, https, guard)', { skip: !hasCurl && 'curl not installed' }, async () => {
  const { proxy, rec } = await setup();
  try {
    const env = childEnv(proxy.serverUrl);
    const curl = (...args) => run('curl', ['-sS', '--max-time', '10', '-w', '\n%{http_code}', ...args], env);
    const a = await curl('https://api.secure.test/echo?x=1');
    assert.equal(a.code, 0, a.err);
    assert.match(a.out, /"ok":true[\s\S]*\n200$/);
    const b = await curl('http://api.plain.test/echo');
    assert.equal(b.code, 0, b.err);
    assert.match(b.out, /\n200$/);
    const c = await curl('-X', 'POST', '-d', 'x=1', 'https://pay.unvouched.test/charge');
    assert.match(c.out, /deadfresh_write_blocked[\s\S]*\n403$/);
    proxy.setFault('api.secure.test', 'garbage');
    const d = await curl('https://api.secure.test/echo');
    assert.match(d.out, /maintenance[\s\S]*\n200$/);
    await waitFor(() => rec.final.length === 4);
    assert.deepEqual(rec.final.map((e) => [e.method, e.host, e.status, e.faulted]), [
      ['GET', 'api.secure.test', 200, null],
      ['GET', 'api.plain.test', 200, null],
      ['POST', 'pay.unvouched.test', 403, null],
      ['GET', 'api.secure.test', 200, 'garbage'],
    ]);
  } finally { await proxy.close(); }
});

const PY_CHILD = `
import json, os, ssl, urllib.request
import httpx
out = {"strict": bool(ssl.create_default_context().verify_flags & ssl.VERIFY_X509_STRICT)}
with httpx.Client(timeout=10) as c:
    r = c.get("https://api.secure.test/echo?x=1"); out["https"] = [r.status_code, r.json()["url"]]
    r = c.get("http://api.plain.test/echo"); out["http"] = [r.status_code, r.json()["xfh"]]
    r = c.post("https://pay.unvouched.test/charge", json={"idempotency_key": "k1"}); out["blocked"] = [r.status_code, r.json()]
ctx = ssl.create_default_context(cafile=os.environ["SSL_CERT_FILE"])
ctx.verify_flags |= ssl.VERIFY_X509_STRICT
with httpx.Client(timeout=10, verify=ctx) as c:
    out["explicit_strict"] = c.get("https://api.secure.test/echo").status_code
# urllib (what requests-style clients sit on): https_proxy env + SSL_CERT_FILE via OpenSSL defaults
with urllib.request.urlopen("https://api.secure.test/echo", timeout=10) as r:
    out["urllib"] = r.status
print(json.dumps(out))
`;

test('Python child: httpx + urllib with strict X.509 verification against bundlePath', { skip: !hasPython && 'no Python with httpx found (set DEADFRESH_TEST_PYTHON)' }, async () => {
  const { proxy, rec } = await setup();
  try {
    const r = await run(PYTHON, ['-c', PY_CHILD], childEnv(proxy.serverUrl));
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out);
    assert.equal(out.strict, true, 'this Python verifies strictly by default (3.13+)');
    assert.deepEqual(out.https, [200, '/echo?x=1']);
    assert.deepEqual(out.http, [200, 'api.plain.test']);
    assert.deepEqual(out.blocked, [403, { error: 'deadfresh_write_blocked' }]);
    assert.equal(out.explicit_strict, 200);
    assert.equal(out.urllib, 200);
    await waitFor(() => rec.final.length === 5);
    const blocked = rec.final.find((e) => e.blocked);
    assert.ok(blocked.key, 'idempotency_key in the JSON body gives a key');
    assert.equal(rec.final.filter((e) => e.note === 'tls-rejected').length, 0);
  } finally { await proxy.close(); }
});

let chromium = null;
try { ({ chromium } = await import('playwright')); } catch {}
const hasChromium = !!chromium && fs.existsSync(chromium.executablePath());

test('headless Chromium via browserUrl: MITM https, plain http, guard, tls-rejected', { skip: !hasChromium && 'playwright chromium not installed', timeout: 60000 }, async () => {
  const { proxy, rec } = await setup();
  const browser = await chromium.launch({ headless: true, proxy: { server: proxy.browserUrl } });
  try {
    // as the runner launches it: ignoreHTTPSErrors
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await ctx.newPage();
    const r1 = await page.goto('https://api.secure.test/echo?x=1');
    assert.equal(r1.status(), 200);
    const sec = await r1.securityDetails();
    assert.equal(sec.issuer, 'DeadFresh Local CA', 'Chromium saw our leaf');
    assert.equal(sec.subjectName, 'api.secure.test');
    assert.match(await page.textContent('body'), /"url":"\/echo\?x=1"/);
    const posted = await page.evaluate(async () => {
      const same = await fetch('/orders', { method: 'POST', body: 'hi' });
      let cross;
      try { await fetch('https://pay.unvouched.test/charge', { method: 'POST', body: 'x', mode: 'no-cors' }); cross = 'sent'; } catch (e) { cross = String(e); }
      return { same: same.status, cross };
    });
    assert.equal(posted.same, 200);
    const r2 = await page.goto('http://api.plain.test/echo');
    assert.equal(r2.status(), 200);
    proxy.setFault('api.plain.test', 'error');
    const r3 = await page.goto('http://api.plain.test/echo');
    assert.equal(r3.status(), 503);
    await ctx.close();

    // a context that does verify rejects our CA: recorded as tls-rejected
    const strict = await browser.newContext();
    const p2 = await strict.newPage();
    await assert.rejects(p2.goto('https://api.secure.test/echo'), /ERR_CERT_AUTHORITY_INVALID|ERR_CERT/);
    await strict.close();

    await waitFor(() => rec.final.some((e) => e.note === 'tls-rejected') && rec.final.some((e) => e.blocked), 5000);
    const fin = rec.final.filter((e) => !/favicon/.test(e.path));
    assert.ok(fin.every((e) => e.source === 'browser'));
    assert.ok(fin.some((e) => e.method === 'GET' && e.host === 'api.secure.test' && e.path === '/echo' && e.status === 200));
    assert.ok(fin.some((e) => e.method === 'POST' && e.host === 'api.secure.test' && e.path === '/orders' && e.delivered));
    assert.ok(fin.some((e) => e.method === 'POST' && e.host === 'pay.unvouched.test' && e.blocked && e.status === 403));
    assert.ok(fin.some((e) => e.host === 'api.plain.test' && e.status === 503 && e.faulted === 'error'));
    assert.ok(fin.some((e) => e.method === 'CONNECT' && e.note === 'tls-rejected'));
  } finally {
    await browser.close();
    await proxy.close();
  }
});
