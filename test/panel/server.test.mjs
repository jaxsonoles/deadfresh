import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { startPanel } from '../../src/panel/server.mjs';

function makeTinyMp4(outPath) {
  execFileSync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'testsrc=duration=1.2:size=320x180:rate=12',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-loglevel', 'error',
    outPath,
  ]);
}

function rawRequest({ port, host = '127.0.0.1', method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        Host: `${host}:${port}`,
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function buildFixtureRun(runId) {
  return {
    id: runId,
    name: 'Greenfork Co-op',
    status: 'done',
    problem: null,
    startedAt: '2026-12-16T10:00:00.000Z',
    finishedAt: '2026-12-16T10:01:12.000Z',
    configPath: '/tmp/deadfresh.config.mjs',
    hosts: [
      {
        host: 'api.paylane.test',
        role: 'payments',
        sources: ['server'],
        requests: 4,
        writes: 2,
        firstStep: 'Pay',
      },
      {
        host: 'mail.postbox.test',
        role: 'email',
        sources: ['server'],
        requests: 1,
        writes: 1,
        firstStep: 'Pay',
      },
    ],
    faults: ['down', 'hang', 'error', 'garbage', 'ghost'],
    journeys: ['Checkout'],
    baseline: {},
    cases: [
      {
        id: 'checkout--api.paylane.test--ghost',
        journey: 'Checkout',
        host: 'api.paylane.test',
        role: 'payments',
        fault: 'ghost',
        cutAt: 'start',
        status: 'done',
        verdict: 'fail',
        reached: true,
        completed: false,
        headline: 'Customer is charged twice when the payment reply is lost.',
        findings: [
          {
            check: 'duplicate-write',
            severity: 'fail',
            title: 'Duplicate write to payments host',
            detail: '2 delivered POST /v1/charges requests with no shared idempotency key.',
            t: 750,
          },
        ],
        steps: [
          { name: 'Open the shop', status: 'ok', attempts: 1, startedAt: 0, endedAt: 400, error: null },
          { name: 'Pay', status: 'failed', attempts: 2, startedAt: 400, endedAt: 1100, error: 'Timed out waiting for confirmation' },
        ],
        traffic: [
          {
            id: 't1', t: 500, source: 'server', method: 'POST', host: 'api.paylane.test',
            path: '/v1/charges', status: 200, faulted: 'ghost', delivered: true, blocked: false,
            key: null, bodyHash: 'abc123', durationMs: 120, note: null,
          },
          {
            id: 't2', t: 850, source: 'server', method: 'POST', host: 'api.paylane.test',
            path: '/v1/charges', status: 200, faulted: 'ghost', delivered: true, blocked: false,
            key: null, bodyHash: 'abc123', durationMs: 115, note: null,
          },
        ],
        events: [
          { t: 400, type: 'cut', text: 'api.paylane.test drops replies' },
          { t: 750, type: 'retry', text: 'User presses Pay again' },
        ],
        kept: { cart: { before: '3 items', after: '0 items' } },
        finalText: 'Something went wrong',
        startedAt: '2026-12-16T10:00:10.000Z',
        durationMs: 1200,
        clip: 'clips/checkout--api.paylane.test--ghost.mp4',
        poster: null,
        strip: null,
        fixPrompt: 'Send an idempotency key on POST /v1/charges and keep the cart on failure.',
      },
      {
        id: 'checkout--mail.postbox.test--down',
        journey: 'Checkout',
        host: 'mail.postbox.test',
        role: 'email',
        fault: 'down',
        cutAt: 'start',
        status: 'done',
        verdict: 'pass',
        reached: true,
        completed: true,
        headline: 'Checkout succeeded even while email was down.',
        findings: [],
        steps: [
          { name: 'Open the shop', status: 'ok', attempts: 1, startedAt: 0, endedAt: 300, error: null },
          { name: 'Pay', status: 'ok', attempts: 1, startedAt: 300, endedAt: 900, error: null },
        ],
        traffic: [],
        events: [],
        kept: { cart: { before: '3 items', after: '3 items' } },
        finalText: 'Order confirmed',
        startedAt: '2026-12-16T10:00:30.000Z',
        durationMs: 900,
        clip: null,
        poster: null,
        strip: null,
        fixPrompt: null,
      },
    ],
    leaks: [],
    totals: { fail: 1, warn: 0, pass: 1, pending: 0 },
  };
}

test('panel server endpoints, Range requests, security guards, SSE, and CLI spawning', async (t) => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'deadfresh-panel-srv-'));
  const outDir = path.join(tmpRoot, '.deadfresh');
  const runId = '20261216-100000';
  const runDir = path.join(outDir, 'runs', runId);
  const clipsDir = path.join(runDir, 'clips');
  await fsp.mkdir(clipsDir, { recursive: true });

  const mp4Path = path.join(clipsDir, 'checkout--api.paylane.test--ghost.mp4');
  makeTinyMp4(mp4Path);
  const mp4Bytes = await fsp.readFile(mp4Path);

  const outsideSecret = path.join(tmpRoot, 'secret.txt');
  await fsp.writeFile(outsideSecret, 'TOP_SECRET_VALUE', 'utf8');
  await fsp.symlink(outsideSecret, path.join(runDir, 'escape-link.txt'));

  const fixtureRun = buildFixtureRun(runId);
  await fsp.writeFile(path.join(runDir, 'report.json'), JSON.stringify(fixtureRun, null, 2), 'utf8');
  await fsp.writeFile(path.join(outDir, 'latest'), runId, 'utf8');

  // Mock CLI script that records argv and sleeps so /api/stop can terminate it
  const spawnLogPath = path.join(tmpRoot, 'spawned-args.json');
  const mockCliPath = path.join(tmpRoot, 'mock-cli.mjs');
  await fsp.writeFile(
    mockCliPath,
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(process.argv.slice(2)));
setInterval(() => {}, 1000);
`,
    'utf8',
  );

  const panel = await startPanel({
    outDir,
    configPath: path.join(tmpRoot, 'deadfresh.config.mjs'),
    port: 0,
    host: '127.0.0.1',
    cliPath: mockCliPath,
    pollMs: 60,
  });

  t.after(async () => {
    await panel.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  const panelUrl = new URL(panel.url);
  const port = Number(panelUrl.port);
  const origin = `http://127.0.0.1:${port}`;

  await t.test('serves UI assets with no CORS headers', async () => {
    const res = await rawRequest({ port, reqPath: '/' });
    assert.equal(res.status, 200);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.equal(res.headers['access-control-allow-origin'], undefined);

    const cssRes = await rawRequest({ port, reqPath: '/style.css' });
    assert.equal(cssRes.status, 200);
    assert.match(String(cssRes.headers['content-type']), /text\/css/);

    const jsRes = await rawRequest({ port, reqPath: '/app.js' });
    assert.equal(jsRes.status, 200);
    assert.match(String(jsRes.headers['content-type']), /javascript/);
  });

  await t.test('GET /api/runs and GET /api/runs/:id return run data', async () => {
    const listRes = await rawRequest({ port, reqPath: '/api/runs' });
    assert.equal(listRes.status, 200);
    const listData = JSON.parse(listRes.body.toString('utf8'));
    assert.equal(listData.latest, runId);
    assert.equal(listData.running, false);
    assert.equal(listData.runs.length, 1);
    assert.equal(listData.runs[0].id, runId);

    const runRes = await rawRequest({ port, reqPath: `/api/runs/${runId}` });
    assert.equal(runRes.status, 200);
    const runData = JSON.parse(runRes.body.toString('utf8'));
    assert.equal(runData.name, 'Greenfork Co-op');
    assert.equal(runData.cases.length, 2);

    const missingRes = await rawRequest({ port, reqPath: '/api/runs/does-not-exist' });
    assert.equal(missingRes.status, 404);

    // The clip's time map is attached so the UI can seek a sped-up clip by recording time
    const map = { version: 1, srcDurationMs: 9000, holdMs: 1800, segments: [{ srcStartMs: 0, srcEndMs: 9000, outStartMs: 0, speed: 1 }] };
    await fsp.writeFile(path.join(clipsDir, 'checkout--api.paylane.test--ghost.map.json'), JSON.stringify(map), 'utf8');
    const withMap = JSON.parse((await rawRequest({ port, reqPath: `/api/runs/${runId}` })).body.toString('utf8'));
    assert.deepEqual(withMap.cases[0].clipMap, map);
    assert.equal(withMap.cases[1].clipMap, undefined);
  });

  await t.test('GET /runs/:id/* supports full, HEAD, partial Range, suffix Range, and 416', async () => {
    const clipUrl = `/runs/${runId}/clips/checkout--api.paylane.test--ghost.mp4`;

    const fullRes = await rawRequest({ port, reqPath: clipUrl });
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers['content-type'], 'video/mp4');
    assert.equal(fullRes.headers['accept-ranges'], 'bytes');
    assert.equal(fullRes.body.length, mp4Bytes.length);
    assert.ok(fullRes.body.equals(mp4Bytes));

    const headRes = await rawRequest({ port, method: 'HEAD', reqPath: clipUrl });
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers['content-length']), mp4Bytes.length);
    assert.equal(headRes.body.length, 0);

    const partRes = await rawRequest({
      port,
      reqPath: clipUrl,
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(partRes.status, 206);
    assert.equal(partRes.headers['content-range'], `bytes 0-1023/${mp4Bytes.length}`);
    assert.equal(partRes.body.length, 1024);
    assert.ok(partRes.body.equals(mp4Bytes.subarray(0, 1024)));

    const suffixRes = await rawRequest({
      port,
      reqPath: clipUrl,
      headers: { Range: 'bytes=-256' },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.body.length, 256);
    assert.ok(suffixRes.body.equals(mp4Bytes.subarray(mp4Bytes.length - 256)));

    const badRange = await rawRequest({
      port,
      reqPath: clipUrl,
      headers: { Range: `bytes=${mp4Bytes.length + 50}-` },
    });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers['content-range'], `bytes */${mp4Bytes.length}`);
  });

  await t.test('rejects path traversal and symlinks escaping run directory', async () => {
    const trav1 = await rawRequest({ port, reqPath: `/runs/${runId}/../../../secret.txt` });
    assert.equal(trav1.status, 403);

    const trav2 = await rawRequest({ port, reqPath: `/runs/${runId}/%2e%2e/%2e%2e/secret.txt` });
    assert.equal(trav2.status, 403);

    const trav3 = await rawRequest({ port, reqPath: `/runs/${runId}/clips/..%2f..%2f..%2fsecret.txt` });
    assert.equal(trav3.status, 403);

    const symlinkRes = await rawRequest({ port, reqPath: `/runs/${runId}/escape-link.txt` });
    assert.equal(symlinkRes.status, 403);
    assert.ok(!symlinkRes.body.toString('utf8').includes('TOP_SECRET_VALUE'));
  });

  await t.test('enforces loopback Host, same-origin Origin, and JSON Content-Type', async () => {
    const badHost = await rawRequest({
      port,
      host: 'evil.example.com',
      reqPath: '/api/runs',
    });
    assert.equal(badHost.status, 403);

    const badGetOrigin = await rawRequest({
      port,
      reqPath: '/api/runs',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(badGetOrigin.status, 403);
    assert.equal(badGetOrigin.headers['access-control-allow-origin'], undefined);

    const missingPostOrigin = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/rehearse',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(missingPostOrigin.status, 403);

    const wrongPostOrigin = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/rehearse',
      headers: {
        Origin: 'http://evil.example.com',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(wrongPostOrigin.status, 403);

    const wrongContentType = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/rehearse',
      headers: {
        Origin: origin,
        'Content-Type': 'text/plain',
      },
      body: '{}',
    });
    assert.equal(wrongContentType.status, 415);

    const badStopOrigin = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/stop',
      headers: {
        Origin: 'https://attacker.test',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(badStopOrigin.status, 403);
  });

  await t.test('validates rehearse filter ids and spawns CLI via args array + stop kills it', async () => {
    const unknownCase = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/rehearse',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cases: ['unknown-case-id'] }),
    });
    assert.equal(unknownCase.status, 400);

    const flagInjection = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/rehearse',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hosts: ['--config=/etc/passwd'] }),
    });
    assert.equal(flagInjection.status, 400);

    const validStart = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/rehearse',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cases: ['checkout--api.paylane.test--ghost'],
        hosts: ['api.paylane.test'],
        faults: ['ghost'],
      }),
    });
    assert.equal(validStart.status, 202);
    const startJson = JSON.parse(validStart.body.toString('utf8'));
    assert.match(startJson.runId, /^\d{8}-\d{6}(-\d+)?$/);

    // Concurrent rehearse rejected with 409
    const duplicateStart = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/rehearse',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(duplicateStart.status, 409);

    // Wait briefly for mock CLI to write args
    let spawnedArgs = null;
    for (let i = 0; i < 30; i++) {
      try {
        spawnedArgs = JSON.parse(await fsp.readFile(spawnLogPath, 'utf8'));
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    assert.deepEqual(spawnedArgs, [
      'run',
      '--run-id', startJson.runId,
      '--config', path.join(tmpRoot, 'deadfresh.config.mjs'),
      '--host', 'api.paylane.test',
      '--fault', 'ghost',
      '--case', 'checkout--api.paylane.test--ghost',
    ]);

    const stopRes = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/stop',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(stopRes.status, 200);
    const stopJson = JSON.parse(stopRes.body.toString('utf8'));
    assert.equal(stopJson.stopped, true);
  });

  await t.test('two quick rehearse requests start one run; a case re-check keeps its cutAt', async () => {
    for (let i = 0; i < 100; i++) {
      if (!JSON.parse((await rawRequest({ port, reqPath: '/api/runs' })).body.toString('utf8')).running) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    await fsp.rm(spawnLogPath, { force: true });
    const post = (body) => rawRequest({
      port, method: 'POST', reqPath: '/api/rehearse',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const badCut = await post({ runId, cases: ['checkout--api.paylane.test--ghost'], cutAt: '--config=/etc/passwd' });
    assert.equal(badCut.status, 400);
    const [a, b] = await Promise.all([
      post({ runId, cases: ['checkout--api.paylane.test--ghost'], cutAt: 'Pay' }),
      post({ runId, cases: ['checkout--api.paylane.test--ghost'], cutAt: 'Pay' }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [202, 409]);
    let spawnedArgs = null;
    for (let i = 0; i < 60 && !spawnedArgs; i++) {
      try { spawnedArgs = JSON.parse(await fsp.readFile(spawnLogPath, 'utf8')); } catch { await new Promise((r) => setTimeout(r, 30)); }
    }
    assert.deepEqual(spawnedArgs.slice(-4), ['--case', 'checkout--api.paylane.test--ghost', '--cut-at', 'Pay']);
    await post({}).then((r) => assert.equal(r.status, 409));
    const stopRes = await rawRequest({
      port, method: 'POST', reqPath: '/api/stop',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(stopRes.status, 200);
  });

  await t.test('reports why the CLI exited when it could not start', async () => {
    const failingCli = path.join(tmpRoot, 'failing-cli.mjs');
    await fsp.writeFile(failingCli, `process.stderr.write('Config error: journeys must have at least one journey\\n'); process.exit(2);\n`, 'utf8');
    const other = await startPanel({ outDir, port: 0, cliPath: failingCli, pollMs: 60 });
    try {
      const otherPort = Number(new URL(other.url).port);
      const started = await rawRequest({
        port: otherPort,
        method: 'POST',
        reqPath: '/api/rehearse',
        headers: { Origin: `http://127.0.0.1:${otherPort}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(started.status, 202);
      let list = null;
      for (let i = 0; i < 100; i++) {
        list = JSON.parse((await rawRequest({ port: otherPort, reqPath: '/api/runs' })).body.toString('utf8'));
        if (list.lastExit) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(list.running, false);
      assert.equal(list.lastExit.code, 2);
      assert.match(list.lastExit.message, /journeys must have/);
    } finally {
      await other.close();
    }
  });

  await t.test('GET /api/stream sends initial run event and live update when report.json changes', async () => {
    const events = [];

    await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/stream',
        headers: { Host: `127.0.0.1:${port}` },
      }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers['content-type']), /text\/event-stream/);
        let buffer = '';
        let updatedWritten = false;

        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            let eventName = 'message';
            let dataStr = '';
            for (const line of lines) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
            }
            if (eventName === 'run' && dataStr) {
              events.push(JSON.parse(dataStr));
              if (events.length === 1 && !updatedWritten) {
                updatedWritten = true;
                const updated = {
                  ...fixtureRun,
                  totals: { fail: 1, warn: 1, pass: 1, pending: 0 },
                };
                const tmpReport = path.join(runDir, 'report.json.tmp');
                fsp.writeFile(tmpReport, JSON.stringify(updated), 'utf8')
                  .then(() => fsp.rename(tmpReport, path.join(runDir, 'report.json')))
                  .catch(reject);
              } else if (events.length >= 2) {
                req.destroy();
                resolve();
              }
            }
          }
        });
      });

      req.on('error', (err) => {
        if (events.length >= 2) resolve();
        else reject(err);
      });
      req.end();

      setTimeout(() => {
        req.destroy();
        reject(new Error(`Timed out waiting for SSE events; received ${events.length}`));
      }, 4000).unref();
    });

    assert.equal(events.length, 2);
    assert.equal(events[0].totals.warn, 0);
    assert.equal(events[1].totals.warn, 1);
  });
});

test('Stop lets the CLI finish its own cleanup, and only forces it after the grace time', async (t) => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'deadfresh-panel-stop-'));
  t.after(() => fsp.rm(tmpRoot, { recursive: true, force: true }));
  const outDir = path.join(tmpRoot, '.deadfresh');
  const ready = path.join(tmpRoot, 'ready');
  const mark = path.join(tmpRoot, 'mark');
  // Like the real CLI: the first SIGTERM starts a cleanup that takes a while (app grace, stand-ins, browser), a second one quits at once.
  const fakeCli = async (name, cleanupMs) => {
    const p = path.join(tmpRoot, name);
    await fsp.writeFile(p, `import fs from 'node:fs';
let n = 0;
process.on('SIGTERM', () => {
  if (++n === 1) setTimeout(() => { fs.writeFileSync(${JSON.stringify(mark)}, 'cleaned up'); process.exit(2); }, ${cleanupMs});
  else { fs.writeFileSync(${JSON.stringify(mark)}, 'quit at once'); process.exit(2); }
});
fs.writeFileSync(${JSON.stringify(ready)}, '1');
setInterval(() => {}, 1000);
`, 'utf8');
    return p;
  };
  const until = async (cond, ms) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await cond()) return true; return false; };
  const exists = (p) => fsp.access(p).then(() => true, () => false);

  async function stopOnce(panelOpts) {
    await fsp.rm(ready, { force: true }); await fsp.rm(mark, { force: true });
    const panel = await startPanel({ outDir, port: 0, pollMs: 60, ...panelOpts });
    try {
      const p = Number(new URL(panel.url).port);
      const headers = { Origin: `http://127.0.0.1:${p}`, 'Content-Type': 'application/json' };
      assert.equal((await rawRequest({ port: p, method: 'POST', reqPath: '/api/rehearse', headers, body: '{}' })).status, 202);
      assert.ok(await until(() => exists(ready), 5000), 'the CLI started');
      const t0 = Date.now();
      const stop = await rawRequest({ port: p, method: 'POST', reqPath: '/api/stop', headers, body: '{}' });
      assert.equal(stop.status, 200);
      assert.ok(Date.now() - t0 < 1000, 'Stop answers at once');
      assert.ok(await until(() => exists(mark), 8000), 'the CLI got to finish');
      return await fsp.readFile(mark, 'utf8');
    } finally { await panel.close(); }
  }

  assert.equal(await stopOnce({ cliPath: await fakeCli('slow-cli.mjs', 4000) }), 'cleaned up', 'not killed while it was still stopping the app');
  assert.equal(await stopOnce({ cliPath: await fakeCli('stuck-cli.mjs', 60000), cleanupGraceMs: 300 }), 'quit at once', 'after the grace time it is told to quit now');
});
