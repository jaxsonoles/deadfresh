import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { findLeaks, hexToIp } from '../../src/proxy/leaks.mjs';

const lanIp = Object.values(os.networkInterfaces()).flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

test('hexToIp decodes /proc/net/tcp and tcp6 addresses', () => {
  assert.equal(hexToIp('0100007F'), '127.0.0.1');
  assert.equal(hexToIp('6407A8C0'), '192.168.7.100');
  assert.equal(hexToIp('00000000000000000000000001000000'), '::1');
  assert.equal(hexToIp('0000000000000000FFFF00006407A8C0'), '192.168.7.100', 'IPv4-mapped');
  assert.equal(hexToIp('B80D0120000000000000000001000000'), '2001:db8::1');
});

test('findLeaks returns [] for no pid', async () => {
  assert.deepEqual(await findLeaks(0), []);
});

/**
 * Spawn a child that opens one connection to each target and, optionally, a grandchild doing the same.
 * Resolves once every connection is up.
 */
function spawnConnector(targets, { grandchild = null } = {}) {
  const code = `
    const net = require('node:net');
    const { spawn } = require('node:child_process');
    const targets = ${JSON.stringify(targets)};
    let up = 0;
    const need = targets.length + (${grandchild ? 1 : 0});
    const done = () => { if (++up === need) process.stdout.write('ready\\n'); };
    for (const [host, port] of targets) net.connect({ host, port }, done);
    ${grandchild ? `const g = spawn(process.execPath, ['-e', ${JSON.stringify(`require('node:net').connect(${JSON.stringify(grandchild)}, () => process.stdout.write('g\\n')); setInterval(() => {}, 1000);`)}], { stdio: ['ignore', 'pipe', 'inherit'] });
    g.stdout.once('data', done);` : ''}
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  return new Promise((resolve, reject) => {
    child.stdout.once('data', () => resolve(child));
    child.once('exit', (c) => reject(new Error(`connector exited ${c}`)));
  });
}

test('findLeaks reports established non-loopback connections in the whole process tree, not loopback ones',
  { skip: (process.platform !== 'linux' && 'Linux only') || (!lanIp && 'no non-loopback IPv4 interface') }, async () => {
    const server = net.createServer((s) => s.on('error', () => {}));
    await new Promise((r) => server.listen(0, '0.0.0.0', r));
    const port = server.address().port;
    const proxyLike = net.createServer((s) => s.on('error', () => {}));
    await new Promise((r) => proxyLike.listen(0, '127.0.0.1', r));
    let child;
    try {
      child = await spawnConnector([[lanIp, port], ['127.0.0.1', port], ['127.0.0.1', proxyLike.address().port]], { grandchild: { host: lanIp, port } });
      const leaks = await findLeaks(child.pid, [proxyLike.address().port]);
      const remotes = leaks.map((l) => l.remote);
      assert.equal(leaks.length, 2, JSON.stringify(leaks));
      assert.deepEqual(remotes, [`${lanIp}:${port}`, `${lanIp}:${port}`]);
      assert.ok(leaks.some((l) => l.pid === child.pid), 'the app itself');
      assert.ok(leaks.some((l) => l.pid !== child.pid), 'and its child process');
      for (const l of leaks) {
        assert.match(l.command, /^node -e$/, 'command is basenames only, no script text');
      }
    } finally {
      if (child) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      server.close();
      proxyLike.close();
    }
  });
