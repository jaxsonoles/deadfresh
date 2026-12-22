// Stopping a real rehearsal midway: the report must say so and nothing may be left running.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BIN = fileURLToPath(new URL('../../bin/deadfresh.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let dir;

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'deadfresh-stop-'));
  // the app calls its own "provider" through a made-up host that is mapped back to the app itself
  writeFileSync(path.join(dir, 'server.mjs'), `import http from 'node:http';
http.createServer(async (q, r) => {
  if (q.url === '/provider') return r.end('ok');
  if (q.url === '/data') { try { return r.end(await (await fetch('http://api.stop.test/provider')).text()); } catch { r.statusCode = 502; return r.end('Sorry, unavailable'); } }
  r.setHeader('content-type', 'text/html');
  r.end('<h1>Stop fixture page</h1><p id=o>...</p><script>fetch("/data").then(x=>x.text()).then(t=>o.textContent=t)</script>');
}).listen(process.env.PORT);`);
  writeFileSync(path.join(dir, 'deadfresh.config.mjs'), `import net from 'node:net';
const port = await new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
export default { name: 'Stop', start: ${JSON.stringify(`node ${path.join(dir, 'server.mjs')}`)}, port, url: 'http://127.0.0.1:{port}', upstreams: { 'api.stop.test': 'http://127.0.0.1:' + port },
  faults: ['hang', 'down', 'error', 'garbage'], patience: 5000,
  journeys: [{ name: 'Look', async run({ page, step }) { await step('See it', async () => { await page.goto('/'); await page.getByText('ok', { exact: true }).waitFor(); }); } }] };`);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const report = () => {
  const latest = path.join(dir, '.deadfresh', 'latest');
  if (!existsSync(latest)) return null;
  try { return JSON.parse(readFileSync(path.join(dir, '.deadfresh', 'runs', readFileSync(latest, 'utf8').trim(), 'report.json'), 'utf8')); } catch { return null; }
};
async function until(cond, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = cond(); if (v) return v; }
  assert.fail(`timed out waiting for ${what}`);
}
const strays = () => execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(dir));
const midCase = (notId) => until(() => { const r = report(); return r && r.id !== notId && r.cases.some((c) => c.status === 'running') && r; }, 60000, 'a running case');
function assertCancelled(r) {
  assert.equal(r.status, 'cancelled');
  assert.ok(r.finishedAt);
  assert.ok(!r.cases.some((c) => c.status === 'running'), 'no case is left running');
}

test('Ctrl-C closes the report as cancelled and leaves nothing running', { skip: process.platform === 'win32' }, async () => {
  const child = spawn(process.execPath, [BIN, 'run'], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  await midCase();
  assert.ok(strays().some((l) => l.includes('server.mjs')), 'the app shows up in the process list while it runs');
  child.kill('SIGINT');
  assert.notEqual(await exited, 0);
  assertCancelled(report());
  await sleep(300);
  assert.deepEqual(strays(), []);
});

test('deadfresh_stop ends an in-flight rehearsal started over MCP', { skip: process.platform === 'win32' }, async () => {
  const before = report()?.id;
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, 'mcp'], stderr: 'ignore' }));
  try {
    const started = await client.callTool({ name: 'deadfresh_rehearse', arguments: { projectDir: dir } });
    assert.ok(!started.isError, JSON.stringify(started.content));
    await midCase(before);
    const stopped = await client.callTool({ name: 'deadfresh_stop', arguments: { projectDir: dir } });
    assert.ok(!stopped.isError, JSON.stringify(stopped.content));
    assertCancelled(await until(() => { const r = report(); return r.status !== 'running' && r; }, 15000, 'the run to stop'));
  } finally { await client.close(); }
  await until(() => strays().length === 0, 5000, 'every process to exit');
});
