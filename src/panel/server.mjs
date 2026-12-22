import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withClipMaps } from '../report/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'ui');
const DEFAULT_CLI_PATH = path.resolve(__dirname, '../../bin/deadfresh.mjs');

const KNOWN_FAULTS = new Set([
  'down',
  'hang',
  'error',
  'garbage',
  'ghost',
  'slow',
  'limit',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const MAX_JSON_BODY_BYTES = 64 * 1024;
/** How long Stop waits for the CLI to stop the app, stand-ins and browser itself (up to ~30 s when they hang). */
const CLEANUP_GRACE_MS = 45000;
const FORCE_KILL_MS = 2000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Parse a Host header value into hostname and port.
 * Rejects malformed values.
 * @param {string | undefined} rawHost
 * @returns {{ hostname: string, port: string } | null}
 */
function parseHostHeader(rawHost) {
  if (typeof rawHost !== 'string' || rawHost.length === 0 || rawHost.length > 255) {
    return null;
  }
  if (/[\s/@\\]/.test(rawHost)) {
    return null;
  }
  try {
    const parsed = new URL(`http://${rawHost}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    // Strip brackets from IPv6 hostname returned by URL if present
    const normalizedHost = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
    return { hostname: normalizedHost, port: parsed.port };
  } catch {
    return null;
  }
}

/**
 * Check if Host header targets loopback on the listening port.
 * @param {string | undefined} rawHost
 * @param {number} actualPort
 */
function isAllowedHost(rawHost, actualPort) {
  const parsed = parseHostHeader(rawHost);
  if (!parsed) return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
  if (parsed.port && Number(parsed.port) !== actualPort) return false;
  if (!parsed.port && actualPort !== 80) return false;
  return true;
}

/**
 * Check if Origin header is strictly same-origin with the request Host.
 * @param {string | undefined} rawOrigin
 * @param {string | undefined} rawHost
 * @param {number} actualPort
 */
function isSameOrigin(rawOrigin, rawHost, actualPort) {
  if (typeof rawOrigin !== 'string' || rawOrigin.length === 0) return false;
  const hostInfo = parseHostHeader(rawHost);
  if (!hostInfo) return false;
  try {
    const originUrl = new URL(rawOrigin);
    if (originUrl.protocol !== 'http:') return false;
    if (originUrl.username || originUrl.password) return false;
    if (originUrl.pathname !== '/' || originUrl.search || originUrl.hash) return false;
    const originHost = originUrl.hostname.toLowerCase();
    const normalizedOriginHost = originHost.startsWith('[') && originHost.endsWith(']')
      ? originHost.slice(1, -1)
      : originHost;
    if (!LOOPBACK_HOSTS.has(normalizedOriginHost)) return false;
    if (normalizedOriginHost !== hostInfo.hostname) return false;
    const originPort = originUrl.port ? Number(originUrl.port) : 80;
    const hostPort = hostInfo.port ? Number(hostInfo.port) : 80;
    return originPort === actualPort && hostPort === actualPort;
  } catch {
    return false;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(text);
}

/**
 * Read JSON body with strict Content-Type and size enforcement.
 * @param {http.IncomingMessage} req
 */
async function readJsonBody(req) {
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string') {
    throw Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 });
  }
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 });
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON body must be an object');
    }
    return parsed;
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

/**
 * New run id in the CLI's format (`YYYYMMDD-HHmmss`, `-2`, `-3`... when taken), so the panel knows
 * which run it started before the CLI writes anything.
 * @param {string} outDir
 */
function newRunId(outDir) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  let id = base;
  let n = 2;
  while (fs.existsSync(path.join(outDir, 'runs', id))) id = `${base}-${n++}`;
  return id;
}

/**
 * Validate a run identifier.
 * @param {string} id
 */
function isValidRunId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && SAFE_ID_RE.test(id) && id !== '.' && id !== '..';
}

/**
 * Resolve a path safely inside a root directory, checking realpath against symlinks.
 * @param {string} rootDir
 * @param {string[]} segments
 * @returns {Promise<string | null>}
 */
async function resolveInsideRoot(rootDir, segments) {
  let realRoot;
  try {
    realRoot = await fsp.realpath(rootDir);
  } catch {
    return null;
  }

  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
  }

  const candidate = path.resolve(realRoot, ...segments);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (candidate !== realRoot && !candidate.startsWith(rootPrefix)) {
    return null;
  }

  let realTarget;
  try {
    realTarget = await fsp.realpath(candidate);
  } catch {
    return null;
  }

  if (realTarget !== realRoot && !realTarget.startsWith(rootPrefix)) {
    return null;
  }

  return realTarget;
}

/**
 * Read `<outDir>/latest` if present and valid.
 * @param {string} outDir
 * @returns {Promise<string | null>}
 */
async function readLatestRunId(outDir) {
  try {
    const raw = (await fsp.readFile(path.join(outDir, 'latest'), 'utf8')).trim();
    if (isValidRunId(raw)) {
      return raw;
    }
  } catch {
    // ignore missing latest file
  }
  return null;
}

/**
 * Read a run's report.json safely.
 * @param {string} outDir
 * @param {string} runId
 * @returns {Promise<{ run: any, mtimeMs: number, size: number, path: string } | null>}
 */
async function readRunReport(outDir, runId) {
  if (!isValidRunId(runId)) return null;
  const runsDir = path.join(outDir, 'runs');
  const reportPath = await resolveInsideRoot(runsDir, [runId, 'report.json']);
  if (!reportPath) return null;
  try {
    const stat = await fsp.stat(reportPath);
    if (!stat.isFile()) return null;
    const raw = await fsp.readFile(reportPath, 'utf8');
    const run = JSON.parse(raw);
    return { run, mtimeMs: stat.mtimeMs, size: stat.size, path: reportPath };
  } catch {
    return null;
  }
}

/**
 * List all valid runs under `<outDir>/runs`.
 * @param {string} outDir
 */
async function listRuns(outDir) {
  const runsDir = path.join(outDir, 'runs');
  let entries;
  try {
    entries = await fsp.readdir(runsDir, { withFileTypes: true });
  } catch {
    return { latest: null, runs: [] };
  }

  const summaries = [];
  for (const entry of entries) {
    if (!isValidRunId(entry.name)) continue;
    const loaded = await readRunReport(outDir, entry.name);
    if (!loaded) continue;
    const { run } = loaded;
    summaries.push({
      id: run.id || entry.name,
      name: run.name || '',
      status: run.status || 'done',
      startedAt: run.startedAt || null,
      finishedAt: run.finishedAt || null,
      totals: run.totals || { fail: 0, warn: 0, pass: 0, pending: 0 },
      problem: run.problem || null,
    });
  }

  summaries.sort((a, b) => {
    const timeA = a.startedAt || a.id;
    const timeB = b.startedAt || b.id;
    return String(timeB).localeCompare(String(timeA));
  });

  const latestFromFile = await readLatestRunId(outDir);
  let latest = null;
  if (latestFromFile && summaries.some((r) => r.id === latestFromFile)) {
    latest = latestFromFile;
  } else if (summaries.length > 0) {
    latest = summaries[0].id;
  }

  return { latest, runs: summaries };
}

/**
 * Parse a single HTTP Range header.
 * @param {string} header
 * @param {number} size
 * @returns {{ start: number, end: number } | 'invalid' | 'unsatisfiable'}
 */
function parseRange(header, size) {
  if (typeof header !== 'string' || !header.startsWith('bytes=')) {
    return 'invalid';
  }
  const spec = header.slice('bytes='.length).trim();
  // Only handle single-range requests cleanly
  if (!spec || spec.includes(',')) {
    return 'invalid';
  }
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return 'invalid';

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (size === 0) return 'unsatisfiable';

  if (startStr === '') {
    // Suffix byte range: bytes=-N
    if (!/^\d+$/.test(endStr)) return 'invalid';
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'unsatisfiable';
    const start = Math.max(0, size - suffixLength);
    return { start, end: size - 1 };
  }

  if (!/^\d+$/.test(startStr)) return 'invalid';
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return 'invalid';
  if (start >= size) return 'unsatisfiable';

  if (endStr === '') {
    return { start, end: size - 1 };
  }

  if (!/^\d+$/.test(endStr)) return 'invalid';
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return 'unsatisfiable';
  const end = Math.min(rawEnd, size - 1);
  return { start, end };
}

/**
 * Serve a static file with optional Range support.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} filePath
 * @param {Record<string, string>} extraHeaders
 */
async function serveFile(req, res, filePath, extraHeaders = {}) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }
  if (!stat.isFile()) {
    sendText(res, 404, 'Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  };

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const parsed = parseRange(rangeHeader, stat.size);
    if (parsed === 'unsatisfiable') {
      res.writeHead(416, {
        ...baseHeaders,
        'Content-Range': `bytes */${stat.size}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }
    if (parsed !== 'invalid') {
      const { start, end } = parsed;
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': chunkSize,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) sendText(res, 500, 'Read error');
        else res.destroy();
      });
      stream.pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': stat.size,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) sendText(res, 500, 'Read error');
    else res.destroy();
  });
  stream.pipe(res);
}

/**
 * Validate a string array parameter against an allowed set.
 * @param {unknown} raw
 * @param {string} fieldName
 * @param {Set<string>} allowed
 * @returns {{ ok: true, values: string[] } | { ok: false, error: string }}
 */
function validateFilterIds(raw, fieldName, allowed) {
  if (raw === undefined || raw === null) {
    return { ok: true, values: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be an array of strings` };
  }
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 256) {
      return { ok: false, error: `Invalid value in ${fieldName}` };
    }
    if (item.startsWith('-') || /[\0\r\n]/.test(item)) {
      return { ok: false, error: `Disallowed characters in ${fieldName}` };
    }
    if (!allowed.has(item)) {
      return { ok: false, error: `Unknown ${fieldName} value: ${item}` };
    }
    out.push(item);
  }
  return { ok: true, values: out };
}

/**
 * Start the DeadFresh local panel HTTP + SSE server.
 * @param {{ outDir: string, configPath?: string, port?: number, host?: string, cliPath?: string, pollMs?: number, cleanupGraceMs?: number }} options
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function startPanel({
  outDir,
  configPath,
  port = 4747,
  host = '127.0.0.1',
  cliPath = DEFAULT_CLI_PATH,
  pollMs = 300,
  cleanupGraceMs = CLEANUP_GRACE_MS,
} = {}) {
  if (!outDir) {
    throw new Error('startPanel requires outDir');
  }

  const resolvedOutDir = path.resolve(outDir);
  const resolvedConfigPath = configPath ? path.resolve(configPath) : undefined;
  const resolvedCliPath = path.resolve(cliPath);

  /** @type {import('node:child_process').ChildProcess | null} */
  let activeChild = null;
  /** True from the moment a rehearse request is accepted until its child is spawned or the request fails. */
  let starting = false;
  /** Run started from this panel; followed by clients that did not pick a run. */
  let startedRunId = null;
  /** @type {{ runId: string, code: number | null, message: string } | null} */
  let lastExit = null;
  let actualPort = port;

  /** @type {Set<{ res: http.ServerResponse, requestedRunId: string | null, lastKey: string, lastRunId: string | null }>} */
  const sseClients = new Set();

  function isRunning() {
    return Boolean(activeChild && activeChild.exitCode === null && !activeChild.killed);
  }

  function signalChild(child, sig) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (child.pid) {
        process.kill(-child.pid, sig);
      } else {
        child.kill(sig);
      }
    } catch {
      try {
        child.kill(sig);
      } catch {
        // already exited
      }
    }
  }

  /**
   * Ask the CLI to stop and let it clean up: it stops the app and stand-ins (their own process groups,
   * which a signal to the CLI's group never reaches), closes the browser and writes the report.
   * Only if it is still there after cleanupGraceMs: a second SIGTERM, which makes the CLI quit at once
   * and kill the groups it started on its way out, then SIGKILL as a last resort.
   */
  function stopChild() {
    if (!activeChild || activeChild.exitCode !== null) {
      return false;
    }
    const child = activeChild;
    signalChild(child, 'SIGTERM');
    const quitTimer = setTimeout(() => {
      signalChild(child, 'SIGTERM');
      setTimeout(() => signalChild(child, 'SIGKILL'), FORCE_KILL_MS).unref();
    }, cleanupGraceMs);
    quitTimer.unref();
    child.once('exit', () => clearTimeout(quitTimer));
    return true;
  }

  function writeSse(res, event, data) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  async function pollSseClient(client, force = false) {
    if (client.res.writableEnded || client.res.destroyed) {
      sseClients.delete(client);
      return;
    }
    let targetRunId = client.requestedRunId;
    if (!targetRunId) {
      const latest = (await readLatestRunId(resolvedOutDir)) || (await listRuns(resolvedOutDir)).latest;
      targetRunId = latest;
      // A run started here may not be `latest` yet (or ever, if it failed before starting): follow it.
      if (startedRunId && (!latest || startedRunId > latest)) {
        targetRunId = (await readRunReport(resolvedOutDir, startedRunId)) ? startedRunId : latest;
      }
    }

    if (!targetRunId) {
      const key = `none:${isRunning()}`;
      if (force || client.lastKey !== key) {
        client.lastKey = key;
        client.lastRunId = null;
        writeSse(client.res, 'status', statusPayload({ latest: null }));
      }
      return;
    }

    const loaded = await readRunReport(resolvedOutDir, targetRunId);
    if (!loaded) {
      const key = `missing:${targetRunId}:${isRunning()}`;
      if (force || client.lastKey !== key) {
        client.lastKey = key;
        writeSse(client.res, 'status', statusPayload({ latest: targetRunId }));
      }
      return;
    }

    const key = `${targetRunId}:${loaded.mtimeMs}:${loaded.size}`;
    if (force || client.lastKey !== key) {
      client.lastKey = key;
      client.lastRunId = targetRunId;
      const run = await withClipMaps(loaded.run, path.dirname(loaded.path));
      writeSse(client.res, 'run', run);
    }
  }

  const pollTimer = setInterval(() => {
    for (const client of sseClients) {
      pollSseClient(client).catch(() => {});
    }
  }, Math.max(50, pollMs));
  pollTimer.unref();

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.write(': keepalive\n\n');
      }
    }
  }, 15000);
  heartbeatTimer.unref();

  function statusPayload(extra = {}) {
    return { running: isRunning(), startedRunId, lastExit, ...extra };
  }

  function broadcastStatus() {
    const payload = statusPayload();
    for (const client of sseClients) {
      writeSse(client.res, 'status', payload);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      // 1. Validate Host header on all requests (DNS rebinding guard)
      if (!isAllowedHost(req.headers.host, actualPort)) {
        sendJson(res, 403, { error: 'Forbidden host' });
        return;
      }

      const method = req.method || 'GET';

      // 2. Validate Origin header:
      //    - Required and strictly same-origin on POST (and any mutating method)
      //    - If present on GET/HEAD, must also be same-origin (no cross-origin fetches)
      const origin = req.headers.origin;
      if (method !== 'GET' && method !== 'HEAD') {
        if (!isSameOrigin(origin, req.headers.host, actualPort)) {
          sendJson(res, 403, { error: 'Origin rejected' });
          return;
        }
      } else if (origin !== undefined) {
        if (!isSameOrigin(origin, req.headers.host, actualPort)) {
          sendJson(res, 403, { error: 'Origin rejected' });
          return;
        }
      }

      const rawUrl = req.url || '/';
      const rawPathOnly = rawUrl.split('?', 1)[0];
      if (
        rawPathOnly.includes('\\') ||
        rawPathOnly.includes('\0') ||
        /(^|\/)\.\.(\/|$)/.test(rawPathOnly) ||
        /%2e%2e/i.test(rawPathOnly) ||
        /%5c/i.test(rawPathOnly)
      ) {
        sendText(res, 403, 'Forbidden path');
        return;
      }

      const url = new URL(rawUrl, `http://${req.headers.host}`);
      const pathname = url.pathname;

      // 3. Static UI assets
      if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/' || pathname === '/index.html') {
          await serveFile(req, res, path.join(UI_DIR, 'index.html'), {
            'Cache-Control': 'no-store',
            'Content-Security-Policy':
              "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'",
          });
          return;
        }
        if (pathname === '/style.css') {
          await serveFile(req, res, path.join(UI_DIR, 'style.css'), {
            'Cache-Control': 'no-store',
          });
          return;
        }
        if (pathname === '/app.js') {
          await serveFile(req, res, path.join(UI_DIR, 'app.js'), {
            'Cache-Control': 'no-store',
          });
          return;
        }
      }

      // 4. GET /api/runs
      if (method === 'GET' && pathname === '/api/runs') {
        const data = await listRuns(resolvedOutDir);
        sendJson(res, 200, {
          latest: data.latest,
          running: isRunning(),
          startedRunId,
          lastExit,
          runs: data.runs,
        });
        return;
      }

      // 5. GET /api/runs/:id
      if (method === 'GET' && pathname.startsWith('/api/runs/')) {
        let rawId;
        try {
          rawId = decodeURIComponent(pathname.slice('/api/runs/'.length));
        } catch {
          sendJson(res, 400, { error: 'Invalid run id encoding' });
          return;
        }
        if (rawId.includes('/')) {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }
        let targetId = rawId;
        if (rawId === 'latest') {
          const { latest } = await listRuns(resolvedOutDir);
          if (!latest) {
            sendJson(res, 404, { error: 'No runs available' });
            return;
          }
          targetId = latest;
        }
        if (!isValidRunId(targetId)) {
          sendJson(res, 400, { error: 'Invalid run id' });
          return;
        }
        const loaded = await readRunReport(resolvedOutDir, targetId);
        if (!loaded) {
          sendJson(res, 404, { error: 'Run not found' });
          return;
        }
        sendJson(res, 200, await withClipMaps(loaded.run, path.dirname(loaded.path)));
        return;
      }

      // 6. GET /api/stream (SSE)
      if (method === 'GET' && pathname === '/api/stream') {
        const requestedRun = url.searchParams.get('run');
        if (requestedRun !== null && requestedRun !== '' && !isValidRunId(requestedRun)) {
          sendJson(res, 400, { error: 'Invalid run id' });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.write('retry: 2000\n\n');

        const client = {
          res,
          requestedRunId: requestedRun || null,
          lastKey: '',
          lastRunId: null,
        };
        sseClients.add(client);

        req.on('close', () => {
          sseClients.delete(client);
        });

        await pollSseClient(client, true);
        return;
      }

      // 7. GET/HEAD /runs/:id/* (clips, posters, strips, etc. with Range + traversal/symlink guard)
      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/runs/')) {
        // Reject raw encoded traversal markers before decoding as well as after
        const rawRest = pathname.slice('/runs/'.length);
        const rawParts = rawRest.split('/');
        if (rawParts.length < 2) {
          sendText(res, 404, 'Not found');
          return;
        }

        const decodedParts = [];
        for (const part of rawParts) {
          let decoded;
          try {
            decoded = decodeURIComponent(part);
          } catch {
            sendText(res, 400, 'Malformed path');
            return;
          }
          if (
            !decoded ||
            decoded === '.' ||
            decoded === '..' ||
            decoded.includes('/') ||
            decoded.includes('\\') ||
            decoded.includes('\0')
          ) {
            sendText(res, 403, 'Forbidden path');
            return;
          }
          decodedParts.push(decoded);
        }

        const [runId, ...relSegments] = decodedParts;
        if (!isValidRunId(runId)) {
          sendText(res, 403, 'Invalid run id');
          return;
        }

        const runsRoot = path.join(resolvedOutDir, 'runs');
        const realRunDir = await resolveInsideRoot(runsRoot, [runId]);
        if (!realRunDir) {
          sendText(res, 404, 'Run not found');
          return;
        }

        const realFilePath = await resolveInsideRoot(realRunDir, relSegments);
        if (!realFilePath) {
          // Could be missing or symlink escaping runDir
          const rawCandidate = path.resolve(realRunDir, ...relSegments);
          try {
            await fsp.lstat(rawCandidate);
            // Exists on disk (e.g., symlink pointing outside runDir) -> 403
            sendText(res, 403, 'Forbidden path');
            return;
          } catch {
            sendText(res, 404, 'Not found');
            return;
          }
        }

        await serveFile(req, res, realFilePath, {
          'Cache-Control': 'no-cache',
        });
        return;
      }

      // 8. POST /api/rehearse
      if (method === 'POST' && pathname === '/api/rehearse') {
        const body = await readJsonBody(req);

        // Checked and set with no await in between, so two quick clicks cannot both start a run.
        if (isRunning() || starting) {
          sendJson(res, 409, { error: 'A rehearsal is already running' });
          return;
        }
        starting = true;
        try {
          const hasFilters =
            (Array.isArray(body.hosts) && body.hosts.length > 0) ||
            (Array.isArray(body.faults) && body.faults.length > 0) ||
            (Array.isArray(body.cases) && body.cases.length > 0) ||
            (Array.isArray(body.journeys) && body.journeys.length > 0);

          // Validate against known run (requested runId or latest run)
          let knownRun = null;
          if (body.runId !== undefined) {
            if (!isValidRunId(body.runId)) {
              sendJson(res, 400, { error: 'Invalid runId' });
              return;
            }
            const loaded = await readRunReport(resolvedOutDir, body.runId);
            knownRun = loaded ? loaded.run : null;
          } else {
            const { latest } = await listRuns(resolvedOutDir);
            if (latest) {
              const loaded = await readRunReport(resolvedOutDir, latest);
              knownRun = loaded ? loaded.run : null;
            }
          }

          const allowedHosts = new Set((knownRun?.hosts || []).map((h) => h.host).filter(Boolean));
          const allowedCases = new Set((knownRun?.cases || []).map((c) => c.id).filter(Boolean));
          const allowedJourneys = new Set((knownRun?.journeys || []).filter(Boolean));
          const allowedFaults = new Set([
            ...KNOWN_FAULTS,
            ...((knownRun?.faults || []).filter((f) => typeof f === 'string' && !f.startsWith('-'))),
          ]);

          if (hasFilters && !knownRun) {
            // If no known run exists, only known faults without host/case/journey ids could exist,
            // so disallow unknown ids cleanly.
            if (
              (Array.isArray(body.hosts) && body.hosts.length > 0) ||
              (Array.isArray(body.cases) && body.cases.length > 0) ||
              (Array.isArray(body.journeys) && body.journeys.length > 0)
            ) {
              sendJson(res, 400, { error: 'No known run to validate filter ids against' });
              return;
            }
          }

          const hostCheck = validateFilterIds(body.hosts, 'hosts', allowedHosts);
          if (!hostCheck.ok) {
            sendJson(res, 400, { error: hostCheck.error });
            return;
          }
          const faultCheck = validateFilterIds(body.faults, 'faults', allowedFaults);
          if (!faultCheck.ok) {
            sendJson(res, 400, { error: faultCheck.error });
            return;
          }
          const caseCheck = validateFilterIds(body.cases, 'cases', allowedCases);
          if (!caseCheck.ok) {
            sendJson(res, 400, { error: caseCheck.error });
            return;
          }
          const journeyCheck = validateFilterIds(body.journeys, 'journeys', allowedJourneys);
          if (!journeyCheck.ok) {
            sendJson(res, 400, { error: journeyCheck.error });
            return;
          }
          // A case is re-checked with the host broken at the same step it was found with.
          const allowedCuts = new Set(['start', ...(knownRun?.cases || []).map((c) => c.cutAt).filter(Boolean)]);
          for (const k of [...Object.values(knownRun?.baseline || {}), ...(knownRun?.cases || [])]) {
            for (const st of k?.steps || []) if (typeof st?.name === 'string') allowedCuts.add(st.name);
          }
          const cutCheck = validateFilterIds(body.cutAt === undefined ? undefined : [body.cutAt], 'cutAt', allowedCuts);
          if (!cutCheck.ok) {
            sendJson(res, 400, { error: cutCheck.error });
            return;
          }

          const runId = newRunId(path.join(resolvedOutDir));
          const args = [resolvedCliPath, 'run', '--run-id', runId];
          const effectiveConfigPath = resolvedConfigPath || knownRun?.configPath;
          if (effectiveConfigPath) {
            args.push('--config', effectiveConfigPath);
          }
          for (const h of hostCheck.values) args.push('--host', h);
          for (const f of faultCheck.values) args.push('--fault', f);
          for (const c of caseCheck.values) args.push('--case', c);
          for (const j of journeyCheck.values) args.push('--journey', j);
          for (const c of cutCheck.values) args.push('--cut-at', c);

          const spawnCwd = effectiveConfigPath
            ? path.dirname(effectiveConfigPath)
            : path.dirname(resolvedOutDir);

          // Args array, no shell. Own process group, so Stop can signal the CLI and anything left in its group.
          // The app and stand-ins run in process groups of their own: the CLI stops them itself when it is told to stop.
          const child = spawn(process.execPath, args, {
            cwd: spawnCwd,
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          child.unref();
          activeChild = child;
          startedRunId = runId;
          lastExit = null;
          broadcastStatus();

          // Keep the tail of stderr: when the CLI cannot even start, this is the only explanation.
          let stderrTail = '';
          child.stderr?.setEncoding('utf8');
          child.stderr?.on('data', (chunk) => {
            stderrTail = (stderrTail + chunk).slice(-4000);
          });

          let ended = false;
          const onEnd = (code, message) => {
            if (ended) return;
            ended = true;
            if (activeChild === child) {
              activeChild = null;
            }
            lastExit = { runId, code, message };
            broadcastStatus();
          };
          child.on('close', (code) => {
            const lines = stderrTail.trim().split('\n').filter(Boolean).slice(-6);
            onEnd(code, code === 0 || code === 1 ? '' : lines.join('\n'));
          });
          child.on('error', (err) => onEnd(null, `Could not start the deadfresh command: ${err.message}`));

          sendJson(res, 202, { ok: true, runId, pid: child.pid ?? null });
          return;
        } finally {
          starting = false;
        }
      }

      // 9. POST /api/stop
      if (method === 'POST' && pathname === '/api/stop') {
        await readJsonBody(req);
        const stopped = stopChild();
        broadcastStatus();
        sendJson(res, 200, { ok: true, stopped });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
      const message = status >= 500 ? 'Internal server error' : err.message;
      if (!res.headersSent) {
        sendJson(res, status, { error: message });
      } else {
        res.destroy();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        actualPort = addr.port;
      }
      resolve();
    });
  });

  const displayHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${displayHost}:${actualPort}`;

  async function close() {
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    stopChild();
    for (const client of sseClients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return { url, close };
}
