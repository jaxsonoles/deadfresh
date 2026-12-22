// Outbound proxy: attributes traffic to the app's server or its page, breaks one host at a time,
// guards against unvouched writes, and records a TrafficEntry per request.
// Never stores or logs headers, bodies, query strings or tokens; token-like path segments are recorded as :secret-<hash>.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createLeafFactory } from './ca.mjs';
import {
  FAULTS, LOCAL_FAULTS, DEFAULT_SLOW_MS,
  ERROR_BODY, LIMIT_BODY, BLOCKED_BODY, GARBAGE_BODY,
} from './faults.mjs';

export { FAULTS } from './faults.mjs';

/**
 * @typedef {{ id:string, t:number, source:'server'|'browser', method:string, host:string, path:string,
 *   status:number|null, faulted:string|null, delivered:boolean, blocked:boolean, key:string|null,
 *   bodyHash:string|null, durationMs:number|null, note:string|null }} TrafficEntry
 */

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::']);
const HOP_BY_HOP = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** @param {string} h */
export function normalizeHost(h) {
  h = String(h || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** @param {string} host */
export function isLoopbackHost(host) {
  host = normalizeHost(host);
  return LOOPBACK.has(host) || host.endsWith('.localhost');
}

/** @param {string} glob */
function globToRegex(glob) {
  const g = normalizeHost(glob);
  return new RegExp('^' + g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
}

/** short hash, never reversible to the value */
function shortHash(v, len = 16) {
  return crypto.createHash('sha256').update(v).digest('hex').slice(0, len);
}

/**
 * A path segment that reads like a credential (Telegram's bot<token>, the last part of a Slack webhook, an API key):
 * a long run of letters and digits mixed together. Words, numbers, dates and slugs like top-10-tips are not.
 */
function secretLike(seg) {
  if (seg.length < 16) return false;
  let s = seg;
  try { s = decodeURIComponent(seg); } catch {}
  const parts = s.split(/[-_.~]/);
  const mixed = (p) => /\d/.test(p) && /[A-Za-z]/.test(p);
  return parts.some((p) => p.length >= 16 && mixed(p)) || (s.length >= 32 && parts.some(mixed));
}

/**
 * The path as it may be stored: token-like segments become `:secret-<6 hex>`. The same value always
 * gives the same mark, so two requests to one endpoint still read as the same path.
 * @param {string} p path without query string
 */
export function redactPath(p) {
  return String(p).split('/').map((seg) => (secretLike(seg) ? `:secret-${shortHash(seg, 6)}` : seg)).join('/');
}

/**
 * Split "host:port" / "[v6]:port" authority.
 * @param {string} auth
 * @param {number} defPort
 */
function parseAuthority(auth, defPort) {
  auth = String(auth || '');
  let host = auth, port = defPort;
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(auth);
  if (m) {
    host = m[1];
    if (m[2]) port = Number(m[2]);
  } else {
    const i = auth.lastIndexOf(':');
    if (i > -1 && auth.indexOf(':') === i) {
      host = auth.slice(0, i);
      port = Number(auth.slice(i + 1)) || defPort;
    }
  }
  return { host: normalizeHost(host), port };
}

function hostHeaderValue(host, port, secure) {
  const h = host.includes(':') ? `[${host}]` : host;
  const def = secure ? 443 : 80;
  return port && port !== def ? `${h}:${port}` : h;
}

/** Remove hop-by-hop headers from a raw header list; returns flat [k, v, ...]. */
function filterRawHeaders(raw, extraDrop = new Set()) {
  const connTokens = new Set();
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'connection') {
      for (const tok of String(raw[i + 1]).split(',')) connTokens.add(tok.trim().toLowerCase());
    }
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i].toLowerCase();
    if (HOP_BY_HOP.has(k) || connTokens.has(k) || extraDrop.has(k)) continue;
    out.push(raw[i], raw[i + 1]);
  }
  return out;
}

/** Hard-close a socket, with a TCP reset where possible. */
function resetSocket(sock) {
  if (!sock || sock.destroyed) return;
  try {
    if (typeof sock.resetAndDestroy === 'function' && sock._handle && !(sock instanceof tls.TLSSocket)) {
      sock.resetAndDestroy();
      return;
    }
  } catch {}
  sock.destroy();
}

/**
 * @param {{
 *   ca?: {cert:string, key:string, certPath?:string},
 *   upstreams?: Record<string,string>,
 *   allowWrites?: string[],
 *   idempotencyHeaders?: string[],
 *   onRequest?: (entry: TrafficEntry) => void,
 * }} [opts]
 */
export async function createProxy(opts = {}) {
  const {
    ca,
    upstreams = {},
    allowWrites = [],
    idempotencyHeaders = ['idempotency-key', 'x-idempotency-key'],
    onRequest,
  } = opts;

  const leafs = ca ? createLeafFactory(ca) : null;
  if (leafs) await leafs.ready();

  /** @type {Map<string, URL>} */
  const upstreamMap = new Map();
  for (const [k, v] of Object.entries(upstreams || {})) {
    const u = new URL(v);
    upstreamMap.set(normalizeHost(k), u);
  }
  const allowRes = (allowWrites || []).map(globToRegex);
  const idemHeaders = (idempotencyHeaders || []).map((h) => h.toLowerCase());

  // trust system roots + our CA (+ NODE_EXTRA_CA_CERTS) for upstream TLS
  const upstreamCAs = [...tls.rootCertificates];
  if (ca?.cert) upstreamCAs.push(ca.cert);
  if (process.env.NODE_EXTRA_CA_CERTS) {
    try { upstreamCAs.push(fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS, 'utf8')); } catch {}
  }
  const httpAgent = new http.Agent({ keepAlive: true });
  const httpsAgent = new https.Agent({ keepAlive: true, ca: upstreamCAs });

  /** @type {Map<string, {id:string, slowMs:number}>} */
  const faults = new Map();
  /** @type {Map<string, Set<import('node:net').Socket>>} */
  const hostSockets = new Map();
  /** every socket we hold, client or upstream */
  const allSockets = new Set();
  /** @type {Set<NodeJS.Timeout>} */
  const timers = new Set();
  /** @type {WeakMap<object, {source:string, host:string, port:number, secure:boolean, raw:net.Socket}>} */
  const tunnelCtx = new WeakMap();
  /** sockets setFault killed on purpose: their failed handshakes are not the client's verdict */
  const killedByUs = new WeakSet();
  let seq = 0;
  let closed = false;

  function hold(sock) {
    if (!sock || allSockets.has(sock)) return;
    allSockets.add(sock);
    sock.once('close', () => allSockets.delete(sock));
    if (closed) sock.destroy();
  }

  function trackHost(sock, host) {
    hold(sock);
    let set = hostSockets.get(host);
    if (!set) hostSockets.set(host, (set = new Set()));
    if (set.has(sock)) return;
    set.add(sock);
    sock.once('close', () => {
      set.delete(sock);
      if (!set.size && hostSockets.get(host) === set) hostSockets.delete(host);
    });
  }

  function later(ms, fn) {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  }

  function emit(entry) {
    if (!onRequest) return;
    try { onRequest(entry); } catch {}
  }

  function writeAllowed(host, port) {
    if (upstreamMap.has(host) || upstreamMap.has(`${host}:${port}`)) return true;
    return allowRes.some((re) => re.test(host));
  }

  /** @returns {{secure:boolean, hostname:string, port:number, basePath:string, rerouted:boolean}} */
  function resolveTarget(host, port, secure) {
    const u = upstreamMap.get(`${host}:${port}`) || upstreamMap.get(host);
    if (u) {
      const s = u.protocol === 'https:';
      return {
        secure: s,
        hostname: normalizeHost(u.hostname),
        port: Number(u.port) || (s ? 443 : 80),
        basePath: u.pathname.replace(/\/+$/, ''),
        rerouted: true,
      };
    }
    return { secure, hostname: host, port, basePath: '', rerouted: false };
  }

  function newEntry(source, method, host, path, fault) {
    /** @type {TrafficEntry} */
    const entry = {
      id: `r${++seq}`,
      t: Date.now(),
      source,
      method,
      host,
      path: redactPath(path),
      status: null,
      faulted: fault ? fault.id : null,
      delivered: false,
      blocked: false,
      key: null,
      bodyHash: null,
      durationMs: null,
      note: null,
    };
    return entry;
  }

  function makeFinisher(entry) {
    let done = false;
    return (patch = {}) => {
      if (done) return;
      done = true;
      Object.assign(entry, patch);
      entry.durationMs = Date.now() - entry.t;
      emit(entry);
    };
  }

  function extractKey(headers, body, contentType) {
    for (const h of idemHeaders) {
      const v = headers[h];
      if (v) return shortHash(String(Array.isArray(v) ? v[0] : v), 12);
    }
    if (body && body.length && body.length < 1024 * 1024) {
      const first = body.subarray(0, 64).toString('utf8').trimStart();
      if (/json/i.test(contentType || '') || first.startsWith('{')) {
        try {
          const obj = JSON.parse(body.toString('utf8'));
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            const v = obj.idempotency_key ?? obj.idempotencyKey;
            if (v !== undefined && v !== null && v !== '') return shortHash(String(v), 12);
          }
        } catch {}
      }
    }
    return null;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
      req.on('aborted', () => reject(new Error('aborted')));
      req.on('close', () => { if (!req.complete) reject(new Error('aborted')); });
    });
  }

  function killClient(req, ctx) {
    const raw = ctx?.raw || req.socket;
    if (req.socket && req.socket !== raw) req.socket.destroy();
    resetSocket(raw);
  }

  function sendLocal(res, status, body, extraHeaders = {}) {
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      ...extraHeaders,
    });
    res.end(body);
  }

  /**
   * Common path for a decoded HTTP request heading to a non-loopback host.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {{source:string, host:string, port:number, secure:boolean, raw:net.Socket, pathWithQuery:string}} ctx
   */
  async function proxyRequest(req, res, ctx) {
    const { source, host, port, secure } = ctx;
    const method = (req.method || 'GET').toUpperCase();
    const path = (ctx.pathWithQuery.split('?')[0].split('#')[0]) || '/';
    const fault = faults.get(host) || null;
    const entry = newEntry(source, method, host, path, fault);
    const finish = makeFinisher(entry);
    trackHost(req.socket, host);
    if (ctx.raw !== req.socket) trackHost(ctx.raw, host);
    entry.key = extractKey(req.headers, null, null);
    emit(entry);

    let body;
    try {
      body = await readBody(req);
    } catch {
      finish({ note: 'client-aborted' });
      return;
    }
    if (body.length) entry.bodyHash = shortHash(body);
    if (!entry.key) entry.key = extractKey(req.headers, body, req.headers['content-type']);
    if (closed) { req.socket.destroy(); return; }

    // faults that never reach the upstream come before the guard
    if (fault && LOCAL_FAULTS.has(fault.id)) {
      switch (fault.id) {
        case 'down':
          killClient(req, ctx);
          finish({ note: 'connection-reset' });
          return;
        case 'hang':
          res.once('close', () => finish({ note: 'hung' }));
          req.socket.once('close', () => finish({ note: 'hung' }));
          return; // never answer
        case 'error':
          sendLocal(res, 503, ERROR_BODY);
          finish({ status: 503 });
          return;
        case 'garbage':
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(GARBAGE_BODY),
          });
          res.end(GARBAGE_BODY);
          finish({ status: 200 });
          return;
        case 'limit':
          sendLocal(res, 429, LIMIT_BODY, { 'retry-after': '30' });
          finish({ status: 429 });
          return;
      }
    }

    // write guard: answers before any upstream contact (also for ghost/slow)
    if (WRITE_METHODS.has(method) && !writeAllowed(host, port)) {
      sendLocal(res, 403, BLOCKED_BODY);
      finish({ status: 403, blocked: true });
      return;
    }

    const target = resolveTarget(host, port, secure);
    // the body is already buffered here, so `expect: 100-continue` would only stall the upstream
    const headers = filterRawHeaders(req.rawHeaders, new Set(['host', 'content-length', 'x-forwarded-host', 'expect']));
    const originalHost = req.headers.host || hostHeaderValue(host, port, secure);
    if (target.rerouted) {
      headers.push('Host', hostHeaderValue(target.hostname, target.port, target.secure));
      headers.push('X-Forwarded-Host', originalHost);
    } else {
      headers.push('Host', originalHost);
      if (req.headers['x-forwarded-host']) headers.push('X-Forwarded-Host', req.headers['x-forwarded-host']);
    }
    if (body.length || req.headers['content-length'] !== undefined || WRITE_METHODS.has(method)) {
      headers.push('Content-Length', String(body.length));
    }

    const mod = target.secure ? https : http;
    let upReq;
    try {
      upReq = mod.request({
        host: target.hostname,
        port: target.port,
        method,
        path: target.basePath + (ctx.pathWithQuery.startsWith('/') ? ctx.pathWithQuery : '/' + ctx.pathWithQuery),
        headers,
        agent: target.secure ? httpsAgent : httpAgent,
        servername: target.secure && !net.isIP(target.hostname) ? target.hostname : undefined,
      });
    } catch (err) {
      killClient(req, ctx);
      finish({ note: `upstream-error:${err.code || 'EINVAL'}` });
      return;
    }
    upReq.on('socket', (s) => hold(s));

    let clientGone = false;
    const onClientClose = () => {
      if (res.writableFinished) return;
      clientGone = true;
      if (fault?.id !== 'ghost') upReq.destroy();
    };
    res.once('close', onClientClose);

    upReq.on('error', (err) => {
      if (clientGone && fault?.id !== 'ghost') { finish({ note: 'client-aborted' }); return; }
      if (!res.headersSent) {
        killClient(req, ctx);
      } else {
        res.destroy();
      }
      finish({ note: `upstream-error:${err.code || 'ERR'}` });
    });

    upReq.on('response', (upRes) => {
      const status = upRes.statusCode || 0;
      entry.status = status;
      entry.delivered = status < 400;

      if (fault?.id === 'ghost') {
        upRes.on('data', () => {});
        upRes.on('end', () => {
          killClient(req, ctx);
          finish({ note: 'reply-dropped' });
        });
        upRes.on('error', () => { killClient(req, ctx); finish({ note: 'reply-dropped' }); });
        return;
      }

      const deliver = () => {
        if (clientGone || res.destroyed) { upRes.destroy(); finish({ note: 'client-aborted' }); return; }
        const outHeaders = filterRawHeaders(upRes.rawHeaders);
        try {
          res.writeHead(status, upRes.statusMessage, outHeaders);
          res.flushHeaders();
        } catch {
          upRes.destroy();
          res.destroy();
          finish({ note: 'bad-upstream-headers' });
          return;
        }
        upRes.pipe(res);
        upRes.on('error', () => { res.destroy(); finish({ note: clientGone ? 'client-aborted' : 'upstream-error:ABORTED' }); });
        res.once('close', () => {
          if (!res.writableFinished) { upRes.destroy(); finish({ note: 'client-aborted' }); }
          else finish();
        });
      };

      if (fault?.id === 'slow') {
        upRes.pause();
        const wait = entry.t + (fault.slowMs ?? DEFAULT_SLOW_MS) - Date.now();
        if (wait > 0) later(wait, deliver); else deliver();
      } else {
        deliver();
      }
    });

    upReq.end(body);
  }

  /** Loopback passthrough for absolute-URI requests: untouched, unrecorded. */
  function passthrough(req, res, url) {
    const headers = filterRawHeaders(req.rawHeaders);
    const mod = url.protocol === 'https:' ? https : http;
    const upReq = mod.request({
      host: normalizeHost(url.hostname),
      port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: url.pathname + url.search,
      headers,
      agent: false,
      rejectUnauthorized: false,
    });
    upReq.on('socket', (s) => hold(s));
    upReq.on('response', (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.statusMessage, filterRawHeaders(upRes.rawHeaders));
      upRes.pipe(res);
      upRes.on('error', () => res.destroy());
    });
    upReq.on('error', () => {
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('bad gateway'); }
      else res.destroy();
    });
    res.once('close', () => { if (!res.writableFinished) upReq.destroy(); });
    req.pipe(upReq);
  }

  /** Request on a listener: absolute-URI forward proxy request. */
  function onOuterRequest(source) {
    return (req, res) => {
      let url;
      try { url = new URL(req.url || ''); } catch { url = null; }
      if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('deadfresh proxy: use me as an HTTP proxy\n');
        return;
      }
      const host = normalizeHost(url.hostname);
      if (isLoopbackHost(host)) return passthrough(req, res, url);
      const secure = url.protocol === 'https:';
      const port = Number(url.port) || (secure ? 443 : 80);
      proxyRequest(req, res, { source, host, port, secure, raw: req.socket, pathWithQuery: (url.pathname || '/') + url.search })
        .catch(() => { try { res.destroy(); } catch {} });
    };
  }

  /** Request decoded inside a CONNECT tunnel (plain or TLS). */
  function onInnerRequest(req, res) {
    const ctx = tunnelCtx.get(req.socket);
    if (!ctx) { req.socket.destroy(); return; }
    let pathWithQuery = req.url || '/';
    if (/^https?:\/\//i.test(pathWithQuery)) {
      try { const u = new URL(pathWithQuery); pathWithQuery = u.pathname + u.search; } catch { pathWithQuery = '/'; }
    }
    proxyRequest(req, res, { ...ctx, pathWithQuery }).catch(() => { try { res.destroy(); } catch {} });
  }

  /** WebSocket / other upgrades: pass through (local faults still apply). */
  function handleUpgrade(req, socket, head, ctx) {
    hold(socket);
    const { source, host, port, secure } = ctx;
    const loop = isLoopbackHost(host);
    const path = ctx.pathWithQuery.split('?')[0] || '/';
    const fault = loop ? null : faults.get(host) || null;
    let entry = null, finish = () => {};
    if (!loop) {
      entry = newEntry(source, (req.method || 'GET').toUpperCase(), host, path, fault);
      finish = makeFinisher(entry);
      trackHost(socket, host);
      if (ctx.raw && ctx.raw !== socket) trackHost(ctx.raw, host);
      emit(entry);
    }
    const rawReply = (status, text, body, extra = '') => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n${extra}connection: close\r\n\r\n${body}`);
    };
    if (fault && LOCAL_FAULTS.has(fault.id)) {
      switch (fault.id) {
        case 'down': resetSocket(ctx.raw || socket); if (ctx.raw && ctx.raw !== socket) socket.destroy(); finish({ note: 'connection-reset' }); return;
        case 'hang': socket.once('close', () => finish({ note: 'hung' })); return;
        case 'error': rawReply(503, 'Service Unavailable', ERROR_BODY); finish({ status: 503 }); return;
        case 'garbage': rawReply(200, 'OK', GARBAGE_BODY); finish({ status: 200 }); return;
        case 'limit': rawReply(429, 'Too Many Requests', LIMIT_BODY, 'retry-after: 30\r\n'); finish({ status: 429 }); return;
      }
    }
    // an Upgrade header must not carry a write past the guard
    if (!loop && WRITE_METHODS.has((req.method || 'GET').toUpperCase()) && !writeAllowed(host, port)) {
      rawReply(403, 'Forbidden', BLOCKED_BODY);
      finish({ status: 403, blocked: true });
      return;
    }
    const target = loop
      ? { secure, hostname: host, port, basePath: '', rerouted: false }
      : resolveTarget(host, port, secure);
    const headers = filterRawHeaders(req.rawHeaders, new Set(['host']));
    headers.push('Connection', 'Upgrade');
    if (req.headers.upgrade) headers.push('Upgrade', req.headers.upgrade);
    const originalHost = req.headers.host || hostHeaderValue(host, port, secure);
    if (target.rerouted) {
      headers.push('Host', hostHeaderValue(target.hostname, target.port, target.secure));
      headers.push('X-Forwarded-Host', originalHost);
    } else headers.push('Host', originalHost);
    const mod = target.secure ? https : http;
    const upReq = mod.request({
      host: target.hostname, port: target.port, method: req.method,
      path: target.basePath + ctx.pathWithQuery, headers, agent: false,
      ca: upstreamCAs, rejectUnauthorized: !loop,
      servername: target.secure && !net.isIP(target.hostname) ? target.hostname : undefined,
    });
    upReq.on('socket', (s) => hold(s));
    upReq.on('upgrade', (upRes, upSock, upHead) => {
      hold(upSock);
      if (entry) { entry.status = upRes.statusCode; entry.delivered = true; }
      let out = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || 'Switching Protocols'}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) out += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      socket.write(out + '\r\n');
      if (upHead?.length) socket.write(upHead);
      if (head?.length) upSock.write(head);
      upSock.pipe(socket).pipe(upSock);
      const end = () => { upSock.destroy(); socket.destroy(); finish(); };
      upSock.on('error', end); socket.on('error', end);
      upSock.on('close', end); socket.on('close', end);
    });
    upReq.on('response', (upRes) => {
      if (entry) { entry.status = upRes.statusCode; entry.delivered = (upRes.statusCode || 0) < 400; }
      let out = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || ''}\r\n`;
      const hs = filterRawHeaders(upRes.rawHeaders);
      for (let i = 0; i < hs.length; i += 2) out += `${hs[i]}: ${hs[i + 1]}\r\n`;
      socket.write(out + 'connection: close\r\n\r\n');
      upRes.pipe(socket);
      upRes.on('end', () => finish());
    });
    upReq.on('error', (err) => {
      resetSocket(ctx.raw || socket);
      socket.destroy();
      finish({ note: `upstream-error:${err.code || 'ERR'}` });
    });
    socket.on('error', () => upReq.destroy());
    upReq.end();
  }

  /** Raw TCP tunnel (loopback CONNECT, or TLS when we have no CA). */
  function rawTunnel(socket, head, host, port, onDone) {
    const up = net.connect({ host, port });
    hold(up);
    up.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket).pipe(up);
    });
    const end = () => { up.destroy(); socket.destroy(); onDone?.(); };
    up.on('error', end); socket.on('error', end);
    up.on('close', end); socket.on('close', end);
  }

  function makeListener(source) {
    const server = http.createServer({ requestTimeout: 0, keepAliveTimeout: 5000 });
    const inner = http.createServer({ requestTimeout: 0, keepAliveTimeout: 5000 });
    server.on('connection', hold);
    server.on('request', onOuterRequest(source));
    server.on('clientError', (_err, sock) => sock.destroy());
    inner.on('request', onInnerRequest);
    inner.on('clientError', (_err, sock) => sock.destroy());
    inner.on('upgrade', (req, socket, head) => {
      const ctx = tunnelCtx.get(socket);
      if (!ctx) { socket.destroy(); return; }
      handleUpgrade(req, socket, head, { ...ctx, pathWithQuery: req.url || '/' });
    });
    server.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url || ''); } catch { socket.destroy(); return; }
      const secure = url.protocol === 'https:' || url.protocol === 'wss:';
      const host = normalizeHost(url.hostname);
      const port = Number(url.port) || (secure ? 443 : 80);
      handleUpgrade(req, socket, head, { source, host, port, secure, raw: socket, pathWithQuery: url.pathname + url.search });
    });

    server.on('connect', (req, socket, head) => {
      hold(socket);
      socket.on('error', () => {});
      const { host, port } = parseAuthority(req.url, 443);
      if (!host) { socket.destroy(); return; }
      if (isLoopbackHost(host)) { rawTunnel(socket, head, host, port); return; }

      const fault = faults.get(host) || null;
      if (fault?.id === 'down') {
        const entry = newEntry(source, 'CONNECT', host, '', fault);
        emit(entry);
        resetSocket(socket);
        makeFinisher(entry)({ note: 'connection-refused' });
        return;
      }
      trackHost(socket, host);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');

      const start = (chunk) => {
        if (closed || socket.destroyed) return;
        socket.pause();
        socket.unshift(chunk);
        if (chunk[0] === 0x16) {
          if (!leafs) {
            // no CA: cannot look inside; tunnel blindly and record that the host was reached
            const entry = newEntry(source, 'CONNECT', host, '', fault);
            emit(entry);
            const fin = makeFinisher(entry);
            const target = resolveTarget(host, port, true);
            socket.removeAllListeners('data');
            const up = net.connect({ host: target.hostname, port: target.port });
            hold(up);
            up.once('connect', () => { entry.delivered = true; socket.pipe(up).pipe(socket); socket.resume(); });
            const end = () => { up.destroy(); socket.destroy(); fin({ note: 'opaque-tunnel' }); };
            up.on('error', end); up.on('close', end); socket.on('close', end);
            return;
          }
          startTls(socket, host, port, source);
        } else {
          tunnelCtx.set(socket, { source, host, port, secure: false, raw: socket });
          inner.emit('connection', socket);
          socket.resume();
        }
      };
      if (head && head.length) start(head);
      else socket.once('data', start);
    });

    function startTls(socket, host, port, source) {
      let secured = false;
      const tlsSock = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: leafs.context(host),
        SNICallback: (name, cb) => {
          try { cb(null, leafs.context(name || host)); } catch (e) { cb(e); }
        },
        ALPNProtocols: ['http/1.1'],
      });
      trackHost(tlsSock, host);
      tlsSock.once('secure', () => { secured = true; });
      let rejectedRecorded = false;
      const onFail = () => {
        if (secured || rejectedRecorded || closed || killedByUs.has(socket) || killedByUs.has(tlsSock)) return;
        rejectedRecorded = true;
        const entry = newEntry(source, 'CONNECT', host, '', faults.get(host) || null);
        emit(entry);
        makeFinisher(entry)({ note: 'tls-rejected' });
      };
      tlsSock.on('error', () => { onFail(); tlsSock.destroy(); socket.destroy(); });
      tlsSock.once('close', () => { onFail(); socket.destroy(); });
      tunnelCtx.set(tlsSock, { source, host, port, secure: true, raw: socket });
      inner.emit('connection', tlsSock);
      // Do not resume the raw socket: TLSSocket replays its buffered ClientHello itself, and a
      // flowing raw socket would emit that chunk to nobody and stall the handshake.
    }

    return { server, inner };
  }

  const listeners = { server: makeListener('server'), browser: makeListener('browser') };
  await Promise.all(Object.values(listeners).map(({ server }) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  })));
  const portOf = (s) => /** @type {net.AddressInfo} */ (s.address()).port;
  const serverPort = portOf(listeners.server.server);
  const browserPort = portOf(listeners.browser.server);

  return {
    serverUrl: `http://127.0.0.1:${serverPort}`,
    browserUrl: `http://127.0.0.1:${browserPort}`,
    ports: [serverPort, browserPort],
    /**
     * @param {string} host
     * @param {string} faultId
     * @param {{slowMs?:number}} [o]
     */
    setFault(host, faultId, { slowMs } = {}) {
      if (!Object.prototype.hasOwnProperty.call(FAULTS, faultId)) throw new Error(`Unknown fault "${faultId}"`);
      const h = normalizeHost(host);
      faults.set(h, { id: faultId, slowMs: slowMs ?? DEFAULT_SLOW_MS });
      const set = hostSockets.get(h);
      if (set) for (const s of [...set]) { killedByUs.add(s); resetSocket(s); }
    },
    /** @param {string} host */
    clearFault(host) {
      faults.delete(normalizeHost(host));
    },
    /** @param {string} host */
    getFault(host) {
      return faults.get(normalizeHost(host))?.id ?? null;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      const waits = [];
      for (const { server, inner } of Object.values(listeners)) {
        waits.push(new Promise((r) => server.close(() => r())));
        server.closeAllConnections?.();
        inner.close(() => {});
        inner.closeAllConnections?.();
      }
      for (const s of [...allSockets]) s.destroy();
      allSockets.clear();
      hostSockets.clear();
      httpAgent.destroy();
      httpsAgent.destroy();
      await Promise.race([Promise.all(waits), new Promise((r) => { const t = setTimeout(r, 500); t.unref(); })]);
    },
  };
}
