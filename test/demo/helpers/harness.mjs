// Offline test bench for the Greenfork demo: the stand-in providers behind a small
// fault gateway, the app in its own process with fetch rerouted to that gateway,
// and browser requests to *.test routed the same way. Faults mirror DeadFresh's.
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createProvidersServer } from '../../../demo/providers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '../../..');
const REROUTE_HELPER = path.join(__dirname, 'fetch-reroute.mjs');

const MAINTENANCE_PAGE = '<!doctype html><html><body><h1>Down for maintenance</h1></body></html>';

export const SERVER_HOSTS = ['api.harvestlink.test', 'api.paylane.test', 'api.postbird.test'];
export const BROWSER_HOSTS = ['tiles.mapnest.test', 'cdn.statpixel.test'];

export async function findFreePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function hostOf(req) {
  return String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
}

/** providers.mjs behind a gateway that can break one host at a time. */
export async function startFaultableProviders(options = {}) {
  const { server: providersServer, state } = createProvidersServer({ minLatencyMs: 20, maxLatencyMs: 40, ...options });
  await new Promise((resolve) => providersServer.listen(0, '127.0.0.1', resolve));
  const realBase = `http://127.0.0.1:${providersServer.address().port}`;

  const faults = new Map();
  const sockets = new Set();
  const seen = [];

  const gateway = http.createServer(async (req, res) => {
    const host = hostOf(req);
    const fault = faults.get(host) || null;
    seen.push({ host, method: req.method, path: req.url, key: req.headers['idempotency-key'] || null, fault });

    if (fault === 'down') return req.socket.destroy();
    if (fault === 'hang') return;
    if (fault === 'error') {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end('{"error":"service_unavailable"}');
    }
    if (fault === 'garbage') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(MAINTENANCE_PAGE);
    }

    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = { ...req.headers };
      delete headers.host;
      delete headers['content-length'];
      delete headers.connection;
      const upstream = await fetch(`${realBase}${req.url}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (fault === 'ghost') return req.socket.destroy();
      const out = {};
      upstream.headers.forEach((v, k) => {
        if (!['transfer-encoding', 'content-encoding', 'content-length', 'connection'].includes(k)) out[k] = v;
      });
      res.writeHead(upstream.status, out);
      res.end(buf);
    } catch {
      req.socket.destroy();
    }
  });
  gateway.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));

  return {
    baseUrl: `http://127.0.0.1:${gateway.address().port}`,
    state,
    seen,
    setFault(host, fault) {
      if (!fault) faults.delete(host);
      else faults.set(host, fault);
      // Like DeadFresh: a new fault also drops kept-alive connections to the gateway.
      for (const s of sockets) s.destroy();
    },
    clearFaults() {
      faults.clear();
      for (const s of sockets) s.destroy();
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => gateway.close(resolve));
      providersServer.closeAllConnections?.();
      await new Promise((resolve) => providersServer.close(resolve));
    },
  };
}

export async function spawnApp({ mode, providersUrl }) {
  const port = await findFreePort();
  const child = spawn(process.execPath, ['--import', REROUTE_HELPER, path.join(ROOT, 'demo/app/server.mjs')], {
    cwd: path.join(ROOT, 'demo'),
    env: { ...process.env, PORT: String(port), MODE: mode, TEST_PROVIDERS_URL: providersUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 8000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`App exited early (${child.exitCode}): ${output}`);
    try {
      const r = await fetch(`${baseUrl}/`);
      if (r.status < 500) break;
    } catch {
      // still starting
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`App did not answer within 8 s: ${output}`);
    }
    await new Promise((r) => setTimeout(r, 60));
  }

  return {
    baseUrl,
    get exited() {
      return child.exitCode !== null;
    },
    get output() {
      return output;
    },
    async close() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    },
  };
}

/** Route the page's requests to *.test hosts through the stand-ins, with optional faults. */
export async function attachOfflineTestRouter(context, providersUrl, browserFaults = new Map()) {
  await context.route('https://*.test/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const fault = browserFaults.get(url.hostname) || null;
    try {
      if (fault === 'down') return await route.abort('connectionreset');
      if (fault === 'hang') return;
      if (fault === 'error') {
        return await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"service_unavailable"}' });
      }
      if (fault === 'garbage') {
        return await route.fulfill({ status: 200, contentType: 'application/json', body: MAINTENANCE_PAGE });
      }
      const headers = { ...req.headers(), 'x-forwarded-host': url.hostname };
      delete headers.host;
      const upstream = await fetch(`${providersUrl}${url.pathname}${url.search}`, {
        method: req.method(),
        headers,
        body: req.postDataBuffer() || undefined,
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (fault === 'ghost') return await route.abort('connectionreset');
      await route.fulfill({
        status: upstream.status,
        contentType: upstream.headers.get('content-type') || 'application/octet-stream',
        headers: { 'access-control-allow-origin': '*' },
        body: buf,
      });
    } catch {
      await route.abort('failed').catch(() => {});
    }
  });
}

/**
 * Everything one case needs: providers, app, and a fresh browser context.
 * `fault` breaks `host` on the server side or in the browser, depending on the host.
 */
export async function startCase(browser, { mode, host = null, fault = null }) {
  const providers = await startFaultableProviders();
  const app = await spawnApp({ mode, providersUrl: providers.baseUrl });
  const browserFaults = new Map();
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, baseURL: app.baseUrl });
  await attachOfflineTestRouter(context, providers.baseUrl, browserFaults);
  const page = await context.newPage();

  const breakHost = (h, f) => {
    if (BROWSER_HOSTS.includes(h)) {
      if (f) browserFaults.set(h, f);
      else browserFaults.delete(h);
    } else {
      providers.setFault(h, f);
    }
  };
  if (host && fault) breakHost(host, fault);

  return {
    providers,
    app,
    context,
    page,
    breakHost,
    heal() {
      browserFaults.clear();
      providers.clearFaults();
    },
    async close() {
      await context.close().catch(() => {});
      await app.close();
      await providers.close();
    },
  };
}

/**
 * Minimal stand-in for DeadFresh's runner: steps get `patience` ms, a step with
 * `retry: true` is tried once more, the journey stops at the first failed step.
 */
export async function runJourney(page, journey, { patience = 6000 } = {}) {
  const steps = [];
  const keepers = {};
  page.setDefaultTimeout(patience);
  let completed = false;
  try {
    await journey.run({
      page,
      keep(name, read) {
        keepers[name] = read;
      },
      async step(name, fn, options = {}) {
        const rec = { name, status: 'ok', attempts: 0, retry: Boolean(options.retry), error: null };
        steps.push(rec);
        for (;;) {
          rec.attempts += 1;
          try {
            await fn();
            if (rec.attempts > 1) rec.status = 'ok-on-retry';
            return;
          } catch (err) {
            if (options.retry && rec.attempts < 2) continue;
            rec.status = 'failed';
            rec.error = String(err && err.message).split('\n')[0];
            throw err;
          }
        }
      },
    });
    completed = true;
  } catch {
    // recorded on the step
  }
  return { completed, steps, keepers };
}

export const RAW_ERROR = /undefined|NaN|\[object Object\]|Unexpected token|ECONNRE|UND_ERR|fetch failed|Internal Server Error|at \w+ \(/;

/** Visible text of the page body, whitespace collapsed. */
export async function visibleText(page) {
  return (await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')).replace(/\s+/g, ' ').trim();
}

export async function visibleSpinners(page) {
  return page.locator('.spinner:visible, [aria-busy="true"]:visible').count();
}
