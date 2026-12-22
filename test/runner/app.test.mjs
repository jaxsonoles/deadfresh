import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { existsSync } from 'node:fs';
import { answers, freePort, listening, runCommand, spawnGroup, startProcess, withPort } from '../../src/runner/app.mjs';

const tmpDirs = [];
after(async () => { for (const d of tmpDirs) await fs.rm(d, { recursive: true, force: true }).catch(() => {}); });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await sleep(50); }
  return cond();
}

/** A tiny app: serves 200 on PORT, spawns a grandchild that ignores SIGTERM, writes both pids to a file. */
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deadfresh-runner-app-'));
  tmpDirs.push(dir);
  await fs.writeFile(path.join(dir, 'grandchild.mjs'), `process.on('SIGTERM', () => {}); process.stdout.write('armed'); setInterval(() => {}, 1000);`);
  await fs.writeFile(path.join(dir, 'server.mjs'), `
    import http from 'node:http';
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    const gc = spawn(process.execPath, [new URL('./grandchild.mjs', import.meta.url).pathname], { stdio: ['ignore', 'pipe', 'ignore'] });
    fs.writeFileSync(process.env.PIDFILE, JSON.stringify({ app: process.pid, grandchild: gc.pid }));
    console.log('booting on', process.env.PORT, process.argv[2]);
    // listen only once the grandchild ignores SIGTERM
    gc.stdout.once('data', () => http.createServer((req, res) => res.end('hi ' + process.env.WHO)).listen(Number(process.env.PORT), '127.0.0.1'));
  `);
  await fs.writeFile(path.join(dir, 'broken.mjs'), `for (let i = 0; i < 30; i++) console.log('line ' + i); console.error('boom: missing DATABASE_URL'); process.exit(3);`);
  await fs.writeFile(path.join(dir, 'silent.mjs'), `import fs from 'node:fs'; if (process.env.PIDFILE) fs.writeFileSync(process.env.PIDFILE, String(process.pid)); for (let i = 0; i < 25; i++) console.log('waiting ' + i); setInterval(() => {}, 1000);`);
  return dir;
}

test('withPort replaces every {port}', () => {
  assert.equal(withPort('http://127.0.0.1:{port}/x?p={port}', 4321), 'http://127.0.0.1:4321/x?p=4321');
  assert.equal(withPort('none', 1), 'none');
});

test('freePort hands out distinct usable ports', async () => {
  const ports = await Promise.all(Array.from({ length: 5 }, () => freePort()));
  assert.equal(new Set(ports).size, 5);
});

test('startProcess: shell, PORT and {port}, ready polling, kills the whole tree', async () => {
  const dir = await fixture();
  const port = await freePort();
  const pidfile = path.join(dir, 'pids.json');
  const h = await startProcess('node server.mjs --port={port}', {
    cwd: dir, port, env: { ...process.env, PIDFILE: pidfile, WHO: 'app-on-{port}' },
    readyUrl: `http://127.0.0.1:${port}/`, readyTimeout: 10000,
  });
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await res.text(), `hi app-on-${port}`);
  assert.ok(h.output().some((l) => l.includes(`booting on ${port} --port=${port}`)));
  const pids = JSON.parse(await fs.readFile(pidfile, 'utf8'));
  assert.ok(alive(pids.app) && alive(pids.grandchild));
  const t = Date.now();
  await h.stop();
  assert.ok(!alive(pids.app), 'app is gone');
  assert.ok(await waitFor(() => !alive(pids.grandchild), 1000), 'grandchild that ignores SIGTERM is SIGKILLed');
  assert.ok(Date.now() - t >= 1900, 'waited the SIGTERM grace first');
  assert.equal(await answers(`http://127.0.0.1:${port}/`, 500), false);
  await h.stop(); // idempotent
});

test('startProcess: exits early -> error with the last 20 lines, nothing left running', async () => {
  const dir = await fixture();
  const port = await freePort();
  await assert.rejects(
    startProcess('node broken.mjs', { cwd: dir, port, readyUrl: `http://127.0.0.1:${port}/`, readyTimeout: 5000 }),
    (err) => {
      assert.match(err.message, /exited before it was ready/);
      assert.match(err.message, /exit code 3/);
      assert.match(err.message, /boom: missing DATABASE_URL/);
      assert.match(err.message, /line 29/);
      assert.doesNotMatch(err.message, /line 5\b/);
      return true;
    });
});

test('startProcess: never ready -> error with output, process group killed', async () => {
  const dir = await fixture();
  const port = await freePort();
  const pidfile = path.join(dir, 'silent.pid');
  const t = Date.now();
  await assert.rejects(
    startProcess('node silent.mjs', { cwd: dir, port, env: { ...process.env, PIDFILE: pidfile }, readyUrl: `http://127.0.0.1:${port}/`, readyTimeout: 1200, name: 'The app' }),
    (err) => {
      assert.match(err.message, /never answered/);
      assert.match(err.message, /waiting 24/);
      return true;
    });
  assert.ok(Date.now() - t < 6000);
  const pid = Number(await fs.readFile(pidfile, 'utf8'));
  assert.ok(pid > 0 && !alive(pid), 'no silent.mjs left behind');
});

test('startProcess: abort signal kills the group', async () => {
  const dir = await fixture();
  const port = await freePort();
  const pidfile = path.join(dir, 'pids.json');
  const ac = new AbortController();
  const h = await startProcess('node server.mjs', {
    cwd: dir, port, env: { ...process.env, PIDFILE: pidfile }, readyUrl: `http://127.0.0.1:${port}/`, signal: ac.signal,
  });
  const pids = JSON.parse(await fs.readFile(pidfile, 'utf8'));
  ac.abort();
  assert.ok(await waitFor(() => !alive(pids.app) && !alive(pids.grandchild), 5000));
  assert.ok(h.exited);
});

test('startProcess: abort while waiting for ready rejects and cleans up', async () => {
  const dir = await fixture();
  const port = await freePort();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(startProcess('node silent.mjs', { cwd: dir, port, readyUrl: `http://127.0.0.1:${port}/`, readyTimeout: 20000, signal: ac.signal }), /Cancelled/);
});

test('startProcess: another server already on the port -> refuses before starting anything', async () => {
  const dir = await fixture();
  const other = net.createServer((s) => { s.on('error', () => {}); s.end(); });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const port = other.address().port;
  const mark = path.join(dir, 'started');
  try {
    assert.equal(await listening(`http://127.0.0.1:${port}/`), true);
    await assert.rejects(
      startProcess('node -e "require(\'fs\').writeFileSync(process.env.MARK, \'1\')"', {
        cwd: dir, port, env: { ...process.env, MARK: mark }, readyUrl: `http://127.0.0.1:${port}/`, readyTimeout: 3000, inUseHint: 'Stop your dev server.',
      }),
      (e) => new RegExp(`^The app cannot start: another server is already running at 127\\.0\\.0\\.1:${port}\\..*Stop your dev server\\.$`).test(e.message),
    );
    await sleep(300);
    assert.equal(existsSync(mark), false, 'the command never ran');
  } finally { other.close(); }
  assert.equal(await listening(`http://127.0.0.1:${port}/`), false, 'nothing there once it closed');
});

test('runCommand: success, failure with output, timeout kills', async () => {
  const dir = await fixture();
  await runCommand('echo ok > done.txt', { cwd: dir });
  assert.equal((await fs.readFile(path.join(dir, 'done.txt'), 'utf8')).trim(), 'ok');
  await assert.rejects(runCommand('echo nope; exit 4', { cwd: dir, name: 'The setup' }), (e) => /exit code 4/.test(e.message) && /nope/.test(e.message));
  await assert.rejects(runCommand('sleep 30', { cwd: dir, timeout: 300 }), /did not finish/);
});

test('stop never signals a group it did not start', async () => {
  // a handle whose process already exited and was reaped: stop() must not signal anything
  const h = spawnGroup('exit 0', {});
  await h.exitedPromise;
  await sleep(50);
  const orig = process.kill;
  const calls = [];
  process.kill = (pid, sig) => { calls.push([pid, sig]); return orig.call(process, pid, sig); };
  try { await h.stop(); } finally { process.kill = orig; }
  assert.ok(calls.every(([, sig]) => sig === 0 || sig === undefined), `only liveness probes, got ${JSON.stringify(calls)}`);
});
