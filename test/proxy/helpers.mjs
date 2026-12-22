// Shared helpers for proxy tests. Everything is local: no internet.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureCA, createLeafFactory } from '../../src/proxy/ca.mjs';

export async function tmpDir(prefix = 'deadfresh-proxy-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

let caPromise;
/** one CA per test process */
export function testCA() {
  caPromise ??= tmpDir().then((d) => ensureCA(path.join(d, 'ca')));
  return caPromise;
}

/**
 * Local upstream server. Records hits (method, url, host, xfh, body).
 * Routes: /echo (JSON), /sse (two events 300 ms apart), /status/<n>, /slowbody
 */
export async function startUpstream({ secure = false, host = '127.0.0.1', ca } = {}) {
  const hits = [];
  const handler = (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      hits.push({ method: req.method, url: req.url, host: req.headers.host, xfh: req.headers['x-forwarded-host'], body });
      const p = req.url.split('?')[0];
      if (p === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: one\n\n');
        setTimeout(() => { res.write('data: two\n\n'); res.end(); }, 300);
        return;
      }
      const m = /^\/status\/(\d+)$/.exec(p);
      const status = m ? Number(m[1]) : 200;
      const out = JSON.stringify({ ok: true, method: req.method, url: req.url, host: req.headers.host, xfh: req.headers['x-forwarded-host'] || null, bodyLength: body.length });
      res.writeHead(status, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] });
      res.end(out);
    });
  };
  let server;
  if (secure) {
    const leafs = createLeafFactory(ca);
    await leafs.ready();
    const leaf = leafs.get(host);
    server = https.createServer({ key: leaf.key, cert: leaf.cert + ca.cert }, handler);
  } else {
    server = http.createServer(handler);
  }
  const upgraded = new Set();
  server.on('upgrade', (req, socket) => {
    hits.push({ method: req.method, url: req.url, host: req.headers.host, upgrade: true });
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(d));
    socket.on('end', () => socket.end()); // like a real WebSocket server: peer closes, we close
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const port = server.address().port;
  return {
    hits, port, server,
    url: `${secure ? 'https' : 'http'}://${host}:${port}`,
    close: () => new Promise((r) => {
      for (const s of upgraded) s.destroy(); // closeAllConnections does not see upgraded sockets
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

function proxyAddr(proxyUrl) {
  const u = new URL(proxyUrl);
  return { host: u.hostname, port: Number(u.port) };
}

function collect(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    res.on('error', reject);
  });
}

/** Node sends DELETE/GET bodies without framing unless told the length. */
function withLength(headers, body) {
  if (body === undefined || Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) return headers;
  return { ...headers, 'content-length': String(Buffer.byteLength(body)) };
}

/**
 * Plain HTTP forward-proxy request.
 * @returns {Promise<{status:number, headers:object, body:string}>}
 */
export function viaHttp(proxyUrl, url, { method = 'GET', headers = {}, body, agent = false, timeout } = {}) {
  const p = proxyAddr(proxyUrl);
  const u = new URL(url);
  headers = withLength(headers, body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: p.host, port: p.port, method, path: u.href, headers: { host: u.host, ...headers }, agent });
    req.on('response', (res) => collect(res).then(resolve, reject));
    req.on('error', reject);
    if (timeout) req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.end(body);
  });
}

/** Open a CONNECT tunnel. Resolves with the raw socket or rejects. */
export function tunnel(proxyUrl, authority) {
  const p = proxyAddr(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: p.host, port: p.port, method: 'CONNECT', path: authority, headers: { host: authority }, agent: false });
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error(`CONNECT ${res.statusCode}`)); return; }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * HTTPS through CONNECT + MITM, verifying against `ca`.
 * @returns {Promise<{status:number, headers:object, body:string}>}
 */
export async function viaHttps(proxyUrl, url, { method = 'GET', headers = {}, body, ca, timeout, rejectUnauthorized = true } = {}) {
  const u = new URL(url);
  headers = withLength(headers, body);
  const port = Number(u.port) || 443;
  const raw = await tunnel(proxyUrl, `${u.hostname}:${port}`);
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: u.hostname, port, method, path: u.pathname + u.search, headers,
      // no `agent` key: with agent:false Node builds a fresh Agent and ignores createConnection
      createConnection: () => tls.connect({ socket: raw, host: u.hostname, servername: net.isIP(u.hostname) ? undefined : u.hostname, ca: ca ? [ca] : undefined, rejectUnauthorized }),
    });
    req.on('response', (res) => collect(res).then(resolve, reject));
    req.on('error', reject);
    if (timeout) req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.end(body);
  });
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Wait until predicate is true or time out. */
export async function waitFor(pred, ms = 2000, step = 10) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(step);
  }
  return pred();
}

/** Collects entries; `final` = entries that have completed (durationMs set). */
export function recorder() {
  const calls = [];
  const entries = new Set();
  return {
    calls,
    onRequest: (e) => { calls.push({ ...e }); entries.add(e); },
    get all() { return [...entries]; },
    get final() { return [...entries].filter((e) => e.durationMs !== null); },
  };
}
