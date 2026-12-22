import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectProject, setupProject, ensureGitignore, envKeyNames, isSecretEnvFile, mcpInstallText, BIN_PATH } from '../../src/init.mjs';
import { loadConfig } from '../../src/config.mjs';
import { main } from '../../src/cli.mjs';

const SECRETS = ['sk_live_SUPERSECRET123', 'secret-host.internal-corp.com', 'sk_test_example_VALUE', 'hunter2', 'prod-only.example-bank.com'];

function fixture(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dt-setup-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

const nodeShop = () => fixture({
  'package.json': { name: 'corner-shop', main: 'server.js', scripts: { start: 'node server.js' }, dependencies: { express: '^5', stripe: '^18', '@sendgrid/mail': '^8' } },
  'server.js': `const express = require('express');
const app = express();
app.get('/healthz', (req, res) => res.send('ok'));
app.post('/pay', async () => { await fetch('https://api.paylane.io/v1/charges', { method: 'POST' }); });
// See https://www.w3.org/TR/html52/ and https://github.com/foo/bar
app.listen(process.env.PORT || 3000);
`,
  'public/app.js': "fetch('https://ignored-public.example-cdn.net/x')",
  '.env': 'STRIPE_SECRET_KEY=sk_live_SUPERSECRET123\nAPI_URL=https://secret-host.internal-corp.com\nDB_PASSWORD=hunter2\n',
  '.env.local': 'STRIPE_SECRET_KEY=sk_live_SUPERSECRET123\n',
  '.env.production': 'X=https://prod-only.example-bank.com\n',
  'config/prod.env': 'URL=https://prod-only.example-bank.com\n',
  '.env.example': '# keys\nSTRIPE_SECRET_KEY=sk_test_example_VALUE\nexport MAPBOX_TOKEN=\nRESEND_API_KEY="hunter2"\n',
});

test('env example parsing keeps key names only', () => {
  assert.deepEqual(envKeyNames('A=1\n# B=2\nexport C="x y"\n  D = 4\nnot a line\nA=again'), ['A', 'C', 'D']);
  for (const n of ['.env', '.env.local', '.env.production', 'prod.env', '.ENV']) assert.equal(isSecretEnvFile(n), true, n);
  for (const n of ['.env.example', '.env.sample', 'env.example', 'server.js']) assert.equal(isSecretEnvFile(n), false, n);
});

test('node project: start, ready path, hosts from packages, literals and env key names', async () => {
  const dir = nodeShop();
  try {
    const info = await inspectProject(dir);
    assert.equal(info.name, 'corner-shop');
    assert.ok(info.stack.includes('node') && info.stack.includes('express'));
    assert.equal(info.start, 'npm start');
    assert.equal(info.readsPortEnv, true);
    assert.equal(info.fixedPort, undefined);
    assert.equal(info.ready, '/healthz');
    const hosts = Object.fromEntries(info.hosts.map((h) => [h.host, h.role]));
    assert.equal(hosts['api.stripe.com'], 'payments');
    assert.equal(hosts['api.sendgrid.com'], 'email');
    assert.equal(hosts['api.mapbox.com'], 'maps');
    assert.equal(hosts['api.resend.com'], 'email');
    assert.ok('api.paylane.io' in hosts);
    assert.ok(!('www.w3.org' in hosts) && !('github.com' in hosts));
    assert.ok(!('ignored-public.example-cdn.net' in hosts), 'public/ is static and skipped');
    assert.deepEqual(info.envKeys, ['STRIPE_SECRET_KEY', 'MAPBOX_TOKEN', 'RESEND_API_KEY']);
    assert.ok(info.notes.some((n) => /Found .*\.env.*did not open/.test(n)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('.env values never leak, from inspect, setup or init', async () => {
  const dir = nodeShop();
  try {
    const res = await setupProject(dir, { write: true });
    const lines = [];
    await main(['init'], { out: (s) => lines.push(s), err: (s) => lines.push(s), env: {}, isTTY: false, cwd: dir });
    const everything = JSON.stringify(res) + lines.join('\n') + readFileSync(path.join(dir, 'deadfresh.config.mjs'), 'utf8');
    for (const s of SECRETS) assert.ok(!everything.includes(s), `leaked ${s}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('python FastAPI project', async () => {
  const dir = fixture({
    'requirements.txt': 'fastapi==0.115\nuvicorn[standard]>=0.30 # server\nopenai\n',
    'app/main.py': 'from fastapi import FastAPI\nimport os\napp = FastAPI()\nPORT = os.environ.get("PORT")\nURL = "https://api.weather.gov/points"\n',
    'venv/lib/x.py': 'URL = "https://should-not-scan.example-venv.org"\n',
  });
  try {
    const info = await inspectProject(dir);
    assert.ok(info.stack.includes('python') && info.stack.includes('fastapi'));
    assert.equal(info.start, 'uvicorn app.main:app --host 127.0.0.1 --port {port}');
    const hosts = info.hosts.map((h) => h.host);
    assert.ok(hosts.includes('api.openai.com'));
    assert.ok(hosts.includes('api.weather.gov'));
    assert.ok(!hosts.includes('should-not-scan.example-venv.org'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pyproject with poetry and django', async () => {
  const dir = fixture({
    'pyproject.toml': '[tool.poetry]\nname = "bookings"\n[tool.poetry.dependencies]\npython = "^3.12"\nDjango = "^5"\nstripe = "*"\n',
    'manage.py': '#!/usr/bin/env python\n',
  });
  try {
    const info = await inspectProject(dir);
    assert.equal(info.name, 'bookings');
    assert.ok(info.stack.includes('django'));
    assert.equal(info.start, 'python manage.py runserver 127.0.0.1:{port} --noreload');
    assert.ok(info.hosts.some((h) => h.host === 'api.stripe.com' && h.role === 'payments'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('next.js with pnpm passes {port} to the dev server', async () => {
  const dir = fixture({ 'package.json': { name: 'web', scripts: { dev: 'next dev' }, dependencies: { next: '15', '@clerk/nextjs': '6' } }, 'pnpm-lock.yaml': '' });
  try {
    const info = await inspectProject(dir);
    assert.equal(info.start, 'pnpm dev -p {port}');
    assert.ok(info.hosts.some((h) => h.host === 'api.clerk.com' && h.role === 'auth'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('docker-compose and a hard-coded port give a fixed port config', async () => {
  const dir = fixture({
    'package.json': { name: 'legacy', scripts: { start: 'node index.js' } },
    'index.js': "require('http').createServer(() => {}).listen(8080);\n",
    'docker-compose.yml': 'services:\n  web:\n    ports:\n      - "8080:8080"\n  db:\n    image: postgres\n',
  });
  try {
    const info = await inspectProject(dir);
    assert.equal(info.fixedPort, 8080);
    assert.deepEqual(info.compose.services, ['web', 'db']);
    assert.ok(info.notes.some((n) => /docker-compose.yml found/.test(n)));
    const res = await setupProject(dir, { write: true });
    assert.match(res.source, /port: 8080/);
    const config = await loadConfig(undefined, { cwd: dir });
    assert.equal(config.port, 8080);
    assert.equal(config.url, 'http://127.0.0.1:8080');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the drafted config loads cleanly, and write never overwrites', async () => {
  const dir = nodeShop();
  try {
    const first = await setupProject(dir);
    assert.equal(first.written, null);
    assert.equal(existsSync(first.configPath), false, 'no write without write: true');
    const res = await setupProject(dir, { write: true });
    assert.equal(res.written, path.join(dir, 'deadfresh.config.mjs'));
    const config = await loadConfig(undefined, { cwd: dir });
    assert.equal(config.start, 'npm start');
    assert.equal(config.ready, '/healthz');
    assert.equal(config.hosts.roles['api.stripe.com'], 'payments');
    assert.deepEqual(config.warnings, []);
    writeFileSync(res.configPath, '// mine\n');
    const again = await setupProject(dir, { write: true });
    assert.equal(again.exists, true);
    assert.equal(again.written, null);
    assert.equal(readFileSync(res.configPath, 'utf8'), '// mine\n');
    assert.match(res.guide, /step\('Plain name'/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('gitignore gets .deadfresh/ once', () => {
  const dir = fixture({ '.gitignore': 'node_modules' });
  try {
    assert.equal(ensureGitignore(dir), true);
    assert.equal(ensureGitignore(dir), false);
    assert.equal(readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'node_modules\n.deadfresh/\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deadfresh init prints the MCP install lines', async () => {
  const dir = nodeShop();
  try {
    const out = [];
    const code = await main(['init'], { out: (s) => out.push(s), err: (s) => out.push(s), env: {}, isTTY: false, cwd: dir });
    assert.equal(code, 0);
    const text = out.join('\n');
    assert.ok(text.includes(`claude mcp add deadfresh -- node ${BIN_PATH} mcp`));
    assert.ok(path.isAbsolute(BIN_PATH) && BIN_PATH.endsWith(path.join('bin', 'deadfresh.mjs')));
    assert.match(text, /"mcpServers"/);
    assert.match(text, /Wrote .*deadfresh.config.mjs/);
    assert.match(text, /Added .deadfresh\/ to .gitignore/);
    assert.match(readFileSync(path.join(dir, '.gitignore'), 'utf8'), /\.deadfresh\//);
    const json = JSON.parse(mcpInstallText('/abs/bin/deadfresh.mjs').split('mcp.json:\n')[1]);
    assert.deepEqual(json, { mcpServers: { deadfresh: { command: 'node', args: ['/abs/bin/deadfresh.mjs', 'mcp'] } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
