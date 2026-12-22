import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { validateConfig } from '../../src/config.mjs';
import { caseId, discover, rehearse } from '../../src/runner/index.mjs';
import { ffmpegPaths } from '../../src/clips/index.mjs';

// ---- a tiny shop: server-side payments call, browser-side analytics script ----
const APP = `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync(process.env.PIDDIR, { recursive: true });
fs.writeFileSync(path.join(process.env.PIDDIR, String(process.pid)), process.env.PORT);
const PAGE = \`<!doctype html><title>Shop</title><h1>Shop</h1>
<p>Cart: <span data-testid="cart">3</span></p>
<button id="pay">Pay</button><div id="out"></div>
<script src="http://cdn.pix.test/p.js"></script>
<script>
document.getElementById('pay').onclick = async () => {
  const out = document.getElementById('out');
  out.innerHTML = '<span class="spinner" style="display:inline-block;width:16px;height:16px"></span> Processing…';
  try {
    const r = await fetch('/api/pay', { method: 'POST' });
    out.textContent = r.ok ? 'Paid!' : 'Payment failed, please try again.';
  } catch { out.textContent = 'Network error'; }
};
</script>\`;
http.createServer(async (req, res) => {
  if (req.url === '/api/pay' && req.method === 'POST') {
    try {
      const r = await fetch('http://api.pay.test/charge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"amount":5}', signal: AbortSignal.timeout(1200) });
      if (!r.ok) throw new Error('bad');
      res.end('{"ok":true}');
    } catch { res.statusCode = 502; res.end('{"ok":false}'); }
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(PAGE);
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

let standIn; let standInUrl; let browser; let charges = 0;
const tmpDirs = [];
before(async () => {
  standIn = http.createServer((req, res) => {
    if (req.url.startsWith('/charge')) { charges++; res.setHeader('content-type', 'application/json'); return res.end('{"id":"ch_1"}'); }
    if (req.url.startsWith('/p.js')) { res.setHeader('content-type', 'text/javascript'); return res.end('window.pix = 1;'); }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => standIn.listen(0, '127.0.0.1', r));
  standInUrl = `http://127.0.0.1:${standIn.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close(); standIn?.closeAllConnections?.(); standIn?.close();
  for (const d of tmpDirs) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function project(overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deadfresh-runner-run-'));
  tmpDirs.push(dir);
  await fs.writeFile(path.join(dir, 'app.mjs'), APP);
  const raw = {
    name: 'Tiny shop',
    start: 'node app.mjs',
    url: 'http://127.0.0.1:{port}',
    ready: '/',
    readyTimeout: 10000,
    env: { PIDDIR: path.join(dir, 'pids') },
    upstreams: { 'api.pay.test': standInUrl, 'cdn.pix.test': standInUrl },
    faults: ['error', 'hang'],
    patience: 1500,
    workers: 2,
    viewport: { width: 640, height: 400 },
    journeys: [{
      name: 'Checkout',
      async run({ page, step, keep }) {
        await step('Open the shop', async () => { await page.goto('/'); await page.getByText('Shop').first().waitFor(); });
        keep('cart', async () => page.getByTestId('cart').innerText());
        await step('Pay', async () => { await page.locator('#pay').click(); await page.getByText('Paid!').waitFor(); }, { retry: true });
        await step('See receipt', async () => { await page.getByText('Paid!').waitFor(); });
      },
    }],
    ...overrides,
  };
  const { config } = validateConfig(raw);
  Object.assign(config, { rootDir: dir, cwd: dir, outDir: path.join(dir, '.deadfresh'), configPath: path.join(dir, 'deadfresh.config.mjs') });
  return { dir, config };
}

const fakeChecks = {
  evaluate(obs) {
    const out = [];
    if (!obs.completed) out.push({ check: 'silent-dead-end', severity: 'fail', title: 'Customer is stuck', detail: obs.final.text.slice(0, 80), t: obs.final.t });
    return out;
  },
  verdictOf: (f) => (f.some((x) => x.severity === 'fail') ? 'fail' : f.length ? 'warn' : 'pass'),
  headlineOf: (f) => (f.length ? f[0].title : 'Failed politely'),
  fixPromptOf: (k) => `Fix ${k.id}`,
};

async function pidsOf(dir) {
  const d = path.join(dir, 'pids');
  if (!existsSync(d)) return [];
  return Promise.all((await fs.readdir(d)).map(async (f) => ({ pid: Number(f), port: await fs.readFile(path.join(d, f), 'utf8') })));
}

test('rehearse: baseline, cases on 2 workers, report written up front and at the end, clip failure is survivable', async () => {
  const { dir, config } = await project();
  const leakCalls = [];
  const reportCalls = [];
  let upFront = null; let running = 0; let maxRunning = 0;
  const run = await rehearse({
    config,
    runId: 'r1',
    deps: {
      browser,
      checks: fakeChecks,
      makeClip: async () => { throw new Error('ffmpeg exploded'); },
      writeReportHtml: async (d) => { reportCalls.push(d); },
      findLeaks: async (pid, ports) => { leakCalls.push({ pid, ports }); return [{ pid, command: 'node app.mjs', remote: '203.0.113.9:443' }]; },
    },
    onEvent: (ev) => {
      if (ev.type === 'run' && ev.status === 'running' && !upFront) upFront = JSON.parse(readFileSync(path.join(config.outDir, 'runs', 'r1', 'report.json'), 'utf8'));
      if (ev.type === 'case' && ev.status === 'running' && !ev.caseId.endsWith('--baseline')) { running++; maxRunning = Math.max(maxRunning, running); }
      if (ev.type === 'case-done' && !ev.caseId.endsWith('--baseline')) running--;
    },
  });

  assert.equal(run.status, 'done', run.problem);
  assert.equal(readFileSync(path.join(config.outDir, 'latest'), 'utf8'), 'r1');
  const onDisk = JSON.parse(readFileSync(path.join(config.outDir, 'runs', 'r1', 'report.json'), 'utf8'));
  assert.equal(onDisk.status, 'done');
  assert.deepEqual(reportCalls, [path.join(config.outDir, 'runs', 'r1')]);

  // pending grid up front
  assert.equal(upFront.cases.length, 4);
  assert.ok(upFront.cases.every((k) => k.status === 'pending'));

  // hosts
  const hosts = Object.fromEntries(run.hosts.map((h) => [h.host, h]));
  assert.deepEqual(Object.keys(hosts).sort(), ['api.pay.test', 'cdn.pix.test']);
  assert.deepEqual(hosts['api.pay.test'].sources, ['server']);
  assert.equal(hosts['api.pay.test'].writes, 1);
  assert.equal(hosts['api.pay.test'].firstStep, 'Pay');
  assert.deepEqual(hosts['cdn.pix.test'].sources, ['browser']);
  assert.equal(hosts['cdn.pix.test'].firstStep, 'Open the shop');

  // leaks from the baseline
  assert.ok(leakCalls.length >= 1);
  assert.ok(leakCalls[0].ports.length === 2);
  assert.deepEqual(run.leaks.map((l) => l.remote), ['203.0.113.9:443']);

  // baseline
  const b = run.baseline.Checkout;
  assert.equal(b.completed, true);
  assert.ok(b.observation && b.observation.final.text.includes('Paid!'));
  assert.deepEqual(b.steps.map((s) => s.status), ['ok', 'ok', 'ok']);

  // cases
  assert.equal(maxRunning, 2, 'two cases ran side by side');
  assert.deepEqual(run.cases.map((k) => k.id).sort(), [
    caseId('Checkout', 'api.pay.test', 'error'), caseId('Checkout', 'api.pay.test', 'hang'),
    caseId('Checkout', 'cdn.pix.test', 'error'), caseId('Checkout', 'cdn.pix.test', 'hang'),
  ].sort());
  for (const k of run.cases) {
    assert.equal(k.status, 'done', `${k.id}: ${k.headline}`);
    assert.equal(k.reached, true, k.id);
    // clip fell back to the raw video, and said so
    assert.match(k.clip, /^videos\/.+\.webm$/);
    assert.ok(existsSync(path.join(config.outDir, 'runs', 'r1', k.clip)), k.clip);
    assert.ok(k.events.some((e) => e.type === 'clip-failed' && /ffmpeg exploded/.test(e.text)));
    // times are ms since the video began
    const cut = k.events.find((e) => e.type === 'cut');
    assert.ok(cut && cut.t >= 0 && cut.t < 3000, JSON.stringify(cut));
    assert.equal(k.events[0].type, 'cut', 'cutAt start: before the first navigation');
    for (const e of k.traffic) assert.ok(e.t > -60000 && e.t < 60000, `traffic t ${e.t}`);
    assert.ok(k.steps[0].startedAt >= cut.t);
  }
  const pay = run.cases.find((k) => k.id === 'checkout--api.pay.test--error');
  assert.equal(pay.completed, false);
  assert.equal(pay.verdict, 'fail');
  assert.equal(pay.headline, 'Customer is stuck');
  assert.equal(pay.fixPrompt, 'Fix checkout--api.pay.test--error');
  assert.deepEqual(pay.steps.map((s) => s.status), ['ok', 'failed', 'skipped']);
  assert.equal(pay.steps[1].attempts, 2);
  const types = pay.events.filter((e) => e.type !== 'clip-failed').map((e) => e.type);
  assert.deepEqual(types.slice(0, 5), ['cut', 'step', 'step', 'retry', 'step-failed']);
  assert.deepEqual(types.slice(5).sort(), ['end', 'finding', 'reload']);
  assert.equal(types.at(-1), 'end');
  assert.ok(pay.events.every((e, i, all) => i === 0 || all[i - 1].t <= e.t || all[i].type === 'clip-failed'), 'events in time order');
  assert.deepEqual(pay.kept, { cart: { before: '3', after: '3' } });
  assert.ok(pay.traffic.filter((e) => e.host === 'api.pay.test').every((e) => e.faulted === 'error'));
  assert.equal(pay.traffic.filter((e) => e.host === 'api.pay.test' && e.method === 'POST').length, 2, 'two presses, two attempts');

  const hang = run.cases.find((k) => k.id === 'checkout--api.pay.test--hang');
  assert.equal(hang.verdict, 'fail');

  // a 503 script is skipped quickly; a hanging render-blocking script stalls the page
  const cdn = run.cases.find((k) => k.id === 'checkout--cdn.pix.test--error');
  assert.equal(cdn.completed, true);
  assert.equal(cdn.verdict, 'pass');
  assert.equal(cdn.events.filter((e) => e.type === 'reload').length, 0);
  assert.deepEqual(cdn.kept, { cart: { before: '3', after: null } });
  const cdnHang = run.cases.find((k) => k.id === 'checkout--cdn.pix.test--hang');
  assert.equal(cdnHang.completed, false);
  assert.deepEqual(cdnHang.steps.map((s) => s.status), ['failed', 'skipped', 'skipped']);

  assert.deepEqual({ ...run.totals }, { fail: 3, warn: 0, pass: 1, pending: 0, crashed: 0 });

  // no orphans, separate ports per case
  const pids = await pidsOf(dir);
  assert.equal(pids.length, 5, 'baseline + 4 cases');
  assert.ok(pids.every((p) => !alive(p.pid)), 'every app process is gone');
  assert.ok(new Set(pids.map((p) => p.port)).size >= 2);
});

test('blocked writes during the baseline stop the run with a clear problem', async () => {
  const { config } = await project({ upstreams: { 'cdn.pix.test': standInUrl }, workers: 1 });
  const run = await rehearse({ config, runId: 'r2', deps: { browser, checks: fakeChecks, makeClip: false, writeReportHtml: null } });
  assert.equal(run.status, 'baseline-failed');
  assert.match(run.problem, /api\.pay\.test/);
  assert.match(run.problem, /upstreams/);
  assert.match(run.problem, /allowWrites/);
  assert.equal(run.cases.length, 0);
  assert.ok(run.baseline.Checkout.traffic.some((e) => e.blocked));
});

test('a failing normal journey stops the run and names the step', async () => {
  const { config } = await project({
    journeys: [{ name: 'Broken', async run({ page, step }) { await step('Open', () => page.goto('/')); await step('Find the unicorn', () => page.getByText('Unicorn').waitFor()); } }],
  });
  const run = await rehearse({ config, runId: 'r3', deps: { browser, checks: fakeChecks, makeClip: false, writeReportHtml: null } });
  assert.equal(run.status, 'baseline-failed');
  assert.match(run.problem, /"Broken" journey failed at step "Find the unicorn"/);
});

test('an app that will not start: baseline-failed with its output', async () => {
  const { config } = await project({ start: 'node -e "console.log(\'no database configured\'); process.exit(1)"' });
  const run = await rehearse({ config, runId: 'r4', deps: { browser, checks: fakeChecks, makeClip: false, writeReportHtml: null } });
  assert.equal(run.status, 'baseline-failed');
  assert.match(run.problem, /no database configured/);
});

test('cutAt a step name: the host breaks as that step begins; untouched hosts pass with reached:false; clip success replaces raw video', async () => {
  const { config } = await project({ cutAt: 'Pay', faults: ['error'], workers: 1 });
  const clips = [];
  const run = await rehearse({
    config, runId: 'r5',
    deps: {
      browser, checks: fakeChecks, writeReportHtml: null,
      makeClip: async ({ video, case: k, outDir, ffmpegPath, ffprobePath }) => { clips.push(video); assert.deepEqual({ ffmpegPath, ffprobePath }, ffmpegPaths()); assert.ok(existsSync(video)); assert.ok(k.events.some((e) => e.type === 'end')); assert.ok(outDir.endsWith('r5')); return { clip: `clips/${k.id}.mp4`, poster: `posters/${k.id}.png`, strip: `strips/${k.id}.png` }; },
    },
  });
  assert.equal(run.status, 'done', run.problem);
  const pay = run.cases.find((k) => k.host === 'api.pay.test');
  const cutEv = pay.events.find((e) => e.type === 'cut');
  const payStep = pay.steps.find((s) => s.name === 'Pay');
  assert.ok(cutEv.t >= payStep.startedAt && cutEv.t - payStep.startedAt < 500);
  assert.equal(pay.events.findIndex((e) => e.type === 'cut'), pay.events.findIndex((e) => e.type === 'step' && e.text === 'Pay') + 1);
  assert.equal(pay.cutAt, 'Pay');
  assert.equal(pay.verdict, 'fail');
  const cdn = run.cases.find((k) => k.host === 'cdn.pix.test');
  assert.equal(cdn.reached, false);
  assert.equal(cdn.verdict, 'pass');
  assert.match(cdn.headline, /never contacted/);
  assert.equal(pay.clip, 'clips/checkout--api.pay.test--error.mp4');
  assert.equal(pay.strip, 'strips/checkout--api.pay.test--error.png');
  assert.ok(clips.length >= 3, 'baseline and both cases');
  for (const v of clips) assert.ok(!existsSync(v), 'raw video removed after a good clip');
});

test('abort: stops quickly with status cancelled and leaves no processes', async () => {
  const { dir, config } = await project({ workers: 2, patience: 3000 });
  const ac = new AbortController();
  let abortedAt = 0;
  const run = await rehearse({
    config, runId: 'r6', signal: ac.signal,
    deps: { browser, checks: fakeChecks, makeClip: false, writeReportHtml: null },
    onEvent: (ev) => { if (!abortedAt && ev.type === 'event' && ev.event?.type === 'step' && !ev.caseId.endsWith('--baseline')) { abortedAt = Date.now(); ac.abort(); } },
  });
  assert.ok(abortedAt > 0);
  assert.ok(Date.now() - abortedAt < 8000, `took ${Date.now() - abortedAt} ms to stop`);
  assert.equal(run.status, 'cancelled');
  assert.ok(run.cases.every((k) => k.status === 'pending' || k.status === 'done'));
  assert.ok(run.cases.some((k) => k.status === 'pending'));
  assert.ok(run.totals.pending >= 1);
  const onDisk = JSON.parse(readFileSync(path.join(config.outDir, 'runs', 'r6', 'report.json'), 'utf8'));
  assert.equal(onDisk.status, 'cancelled');
  const pids = await pidsOf(dir);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(pids.every((p) => !alive(p.pid)), 'no app process survives the abort');
});

test('discover: baseline only, hosts listed, no cases', async () => {
  const { config } = await project();
  const run = await discover({ config, runId: 'r7', deps: { browser, checks: fakeChecks, makeClip: false, writeReportHtml: null } });
  assert.equal(run.status, 'done', run.problem);
  assert.equal(run.cases.length, 0);
  assert.deepEqual(run.hosts.map((h) => h.host).sort(), ['api.pay.test', 'cdn.pix.test']);
  assert.match(run.baseline.Checkout.clip, /^videos\//);
});

test('only: filters hosts, faults and cases', async () => {
  const { config } = await project({ workers: 1 });
  const run = await rehearse({ config, runId: 'r8', only: { cases: ['checkout--cdn.pix.test--error'] }, deps: { browser, checks: fakeChecks, makeClip: false, writeReportHtml: null } });
  assert.equal(run.status, 'done', run.problem);
  assert.deepEqual(run.cases.map((k) => k.id), ['checkout--cdn.pix.test--error']);
});

const noClips = { browser, checks: fakeChecks, makeClip: false, writeReportHtml: null };

test('a fixed port another server already holds: the app is not started, and the problem says what to do', async () => {
  const other = http.createServer((req, res) => res.end('<h1>Shop</h1><p>my dev server</p>'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const { dir, config } = await project({ port: other.address().port, workers: 1 });
  try {
    const run = await rehearse({ config, runId: 'r9', deps: noClips });
    assert.equal(run.status, 'baseline-failed');
    assert.match(run.problem, new RegExp(`already running at 127\\.0\\.0\\.1:${config.port}`));
    assert.match(run.problem, /remove port from deadfresh\.config\.mjs and use \{port\} in url and start/);
    assert.deepEqual(await pidsOf(dir), [], 'the app was never started');
  } finally { other.close(); }
});

test('an app whose ready path needs the broken host still counts as up', async () => {
  const { dir, config } = await project({ ready: '/health', faults: ['error'], workers: 1 });
  await fs.writeFile(path.join(dir, 'app.mjs'), APP.replace("  res.setHeader('content-type', 'text/html; charset=utf-8');",
    `  if (req.url === '/health') {
    try { const r = await fetch('http://api.pay.test/p.js', { signal: AbortSignal.timeout(1000) }); res.statusCode = r.ok ? 200 : 503; } catch { res.statusCode = 503; }
    return res.end();
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');`));
  const seen = [];
  const checks = { ...fakeChecks, evaluate: (obs, b, o) => { seen.push(obs); return fakeChecks.evaluate(obs, b, o); } };
  const run = await rehearse({ config, runId: 'r10', only: { cases: ['checkout--api.pay.test--error'] }, deps: { ...noClips, checks } });
  assert.equal(run.status, 'done', run.problem);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].appExited, false);
  assert.equal(seen[0].appAnswers, true, 'a 503 from /health while api.pay.test is broken is not a crash');
});

test('only.cases: a fault outside config.faults is still run; the config check counts even when the host was never contacted', async () => {
  const { config } = await project({
    cutAt: 'Pay', faults: ['error', 'hang'], workers: 1,
    check({ host, fail }) { if (host === 'cdn.pix.test') fail('The promo banner is missing', 'The shop shows a banner from cdn.pix.test.'); },
  });
  const run = await rehearse({ config, runId: 'r11', only: { cases: ['checkout--cdn.pix.test--limit'] }, deps: { browser, makeClip: false, writeReportHtml: null } });
  assert.equal(run.status, 'done', run.problem);
  assert.deepEqual(run.cases.map((k) => k.id), ['checkout--cdn.pix.test--limit']);
  assert.deepEqual(run.faults, ['limit']);
  const k = run.cases[0];
  assert.equal(k.fault, 'limit');
  assert.equal(k.reached, false);
  assert.equal(k.verdict, 'fail');
  assert.deepEqual(k.findings.map((f) => f.check), ['custom']);
  assert.equal(k.headline, 'The promo banner is missing');
  assert.ok(k.fixPrompt);
});

test('only.cases naming a case that cannot be built: could not run, with the id in the problem', async () => {
  const { config } = await project({ workers: 1 });
  const run = await rehearse({ config, runId: 'r12', only: { cases: ['checkout--nowhere.test--error'] }, deps: noClips });
  assert.equal(run.status, 'baseline-failed');
  assert.match(run.problem, /"checkout--nowhere\.test--error"/);
  assert.match(run.problem, /did not contact nowhere\.test/);
  assert.deepEqual(run.cases, []);
});
