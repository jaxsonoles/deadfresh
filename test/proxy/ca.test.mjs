import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';
import { ensureCA, createLeafFactory, caExists } from '../../src/proxy/ca.mjs';
import { proxyEnv } from '../../src/proxy/env.mjs';
import { FAULTS, FAULT_IDS, DEFAULT_FAULTS, isFault } from '../../src/proxy/faults.mjs';
import { tmpDir } from './helpers.mjs';

const CA_MODULE = fileURLToPath(new URL('../../src/proxy/ca.mjs', import.meta.url));

test('ensureCA creates once, reuses, key file is 0600, bundle = system roots + ours', async () => {
  const dir = path.join(await tmpDir(), 'ca');
  assert.equal(caExists(dir), false);
  const a = await ensureCA(dir);
  assert.equal(caExists(dir), true);
  const st = await fs.stat(path.join(dir, 'ca-key.pem'));
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(await fs.readFile(a.certPath, 'utf8'), a.cert);

  const b = await ensureCA(dir);
  assert.equal(b.cert, a.cert, 'second call reuses the same CA');
  assert.equal(b.key, a.key);

  const bundle = await fs.readFile(a.bundlePath, 'utf8');
  assert.ok(bundle.includes(a.cert.trim()), 'bundle contains our CA');
  const n = bundle.match(/BEGIN CERTIFICATE/g).length;
  assert.ok(n > 10, `bundle carries system roots too (${n} certs)`);

  // concurrent callers in one process get one CA
  const dir2 = path.join(await tmpDir(), 'ca');
  const [c1, c2] = await Promise.all([ensureCA(dir2), ensureCA(dir2)]);
  assert.equal(c1.cert, c2.cert);
});

test('ensureCA: parallel processes sharing a dir end up with one matching cert + key', async () => {
  const dir = path.join(await tmpDir(), 'ca');
  const code = `import(${JSON.stringify(CA_MODULE)}).then(async (m) => { const c = await m.ensureCA(${JSON.stringify(dir)}); process.stdout.write(c.cert); })`;
  const run = () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('exit', (c) => (c === 0 ? resolve(out) : reject(new Error(`exit ${c}`))));
  });
  const outs = await Promise.all([run(), run(), run(), run()]);
  for (const o of outs) assert.equal(o, outs[0]);
  const again = await ensureCA(dir);
  assert.equal(again.cert, outs[0]);
  const cert = forge.pki.certificateFromPem(again.cert);
  const key = forge.pki.privateKeyFromPem(again.key);
  assert.ok(cert.publicKey.n.equals(key.n), 'key on disk matches cert on disk');
  await assert.rejects(fs.stat(path.join(dir, '.ca.lock')));
});

test('ensureCA replaces a CA whose key does not match its cert', async () => {
  const dir = path.join(await tmpDir(), 'ca');
  const a = await ensureCA(dir);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await fs.writeFile(a.keyPath, other.privateKey);
  const b = await ensureCA(dir);
  assert.notEqual(b.cert, a.cert);
  const cert = forge.pki.certificateFromPem(b.cert);
  assert.ok(cert.publicKey.n.equals(forge.pki.privateKeyFromPem(b.key).n));
});

test('CA and leaf carry the extensions strict verifiers (Python 3.13+, Chromium) require', async () => {
  const ca = await ensureCA(path.join(await tmpDir(), 'ca'));
  const caX = new crypto.X509Certificate(ca.cert);
  assert.equal(caX.ca, true);
  const caF = forge.pki.certificateFromPem(ca.cert);
  const bc = caF.getExtension('basicConstraints');
  assert.equal(bc.cA, true);
  assert.equal(bc.critical, true);
  const ku = caF.getExtension('keyUsage');
  assert.equal(ku.critical, true);
  assert.equal(ku.keyCertSign, true);
  const ski = caF.getExtension('subjectKeyIdentifier');
  assert.ok(ski?.subjectKeyIdentifier);

  const leafs = createLeafFactory(ca);
  await leafs.ready();
  const one = leafs.get('API.Example.test');
  assert.equal(leafs.get('api.example.test'), one, 'cached per host, case-insensitive');
  const two = leafs.get('other.example.test');
  assert.equal(two.key, one.key, 'one leaf key pair shared by every leaf');
  assert.notEqual(two.cert, one.cert);
  assert.equal(leafs.size, 2);

  const leafX = new crypto.X509Certificate(one.cert);
  assert.equal(leafX.ca, false);
  assert.ok(leafX.verify(caX.publicKey), 'signed by our CA');
  assert.ok(leafX.checkIssued(caX));
  assert.equal(leafX.subjectAltName, 'DNS:api.example.test');
  assert.equal(leafX.checkHost('api.example.test'), 'api.example.test');
  const leafF = forge.pki.certificateFromPem(one.cert);
  const aki = leafF.getExtension('authorityKeyIdentifier');
  assert.ok(aki, 'leaf has authorityKeyIdentifier');
  // AKI keyIdentifier = CA SKI (DER: SEQUENCE { [0] keyid })
  const akiDer = forge.asn1.fromDer(aki.value);
  assert.equal(forge.util.bytesToHex(akiDer.value[0].value), ski.subjectKeyIdentifier);
  assert.equal(leafF.getExtension('basicConstraints').cA, false);
  assert.ok(leafF.getExtension('extKeyUsage').serverAuth);
  const days = (leafF.validity.notAfter - leafF.validity.notBefore) / 864e5;
  assert.ok(days < 398, 'leaf lifetime under the browser limit');

  const ip = new crypto.X509Certificate(leafs.get('127.0.0.2').cert);
  assert.equal(ip.subjectAltName, 'IP Address:127.0.0.2');
  assert.equal(ip.checkIP('127.0.0.2'), '127.0.0.2');

  // OpenSSL's strict mode is what Python 3.13+ turns on by default
  const has = spawnSync('openssl', ['version']);
  if (has.status === 0) {
    const d = await tmpDir();
    await fs.writeFile(path.join(d, 'leaf.pem'), one.cert);
    const r = spawnSync('openssl', ['verify', '-x509_strict', '-purpose', 'sslserver', '-CAfile', ca.certPath, path.join(d, 'leaf.pem')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
});

test('proxyEnv routes every common client through the proxy and trusts our CA', () => {
  const env = proxyEnv('http://127.0.0.1:1234', { certPath: '/x/ca.pem', bundlePath: '/x/ca-bundle.pem' });
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) assert.equal(env[k], 'http://127.0.0.1:1234');
  for (const k of ['NO_PROXY', 'no_proxy']) {
    for (const h of ['localhost', '127.0.0.1', '::1']) assert.ok(env[k].split(',').includes(h), `${k} has ${h}`);
    assert.ok(!env[k].includes('['), 'no bracketed IPv6: httpx cannot parse it');
  }
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(env.DEADFRESH, '1');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/x/ca.pem');
  for (const k of ['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO']) assert.equal(env[k], '/x/ca-bundle.pem');
  const bare = proxyEnv('http://127.0.0.1:1');
  assert.equal(bare.NODE_EXTRA_CA_CERTS, undefined);
});

test('FAULTS catalogue has the documented ids and labels', () => {
  assert.deepEqual(Object.fromEntries(Object.values(FAULTS).map((f) => [f.id, f.label])), {
    down: 'Down', hang: 'Hangs', error: 'Errors', garbage: 'Nonsense', ghost: 'Lost reply', slow: 'Slow', limit: 'Rate limited',
  });
  assert.deepEqual([...FAULT_IDS].sort(), Object.keys(FAULTS).sort());
  assert.deepEqual([...DEFAULT_FAULTS], ['down', 'hang', 'error', 'garbage', 'ghost']);
  for (const f of Object.values(FAULTS)) assert.ok(f.blurb.length > 10);
  assert.equal(isFault('ghost'), true);
  assert.equal(isFault('toString'), false);
});
