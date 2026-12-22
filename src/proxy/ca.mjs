// Local certificate authority for HTTPS interception.
// ensureCA(dir) creates (once) and reuses a CA; createLeafFactory(ca) mints per-host leaf certs.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import tls from 'node:tls';
import net from 'node:net';
import { promisify } from 'node:util';
import forge from 'node-forge';

const generateKeyPair = promisify(crypto.generateKeyPair);

const CERT_FILE = 'ca.pem';
const KEY_FILE = 'ca-key.pem';
const BUNDLE_FILE = 'ca-bundle.pem';
const LOCK_FILE = '.ca.lock';
const SYSTEM_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
  '/etc/ssl/ca-bundle.pem',
];

/** RSA key pair via node:crypto (native, fast) converted to forge objects. */
async function newKeyPair() {
  const { publicKey, privateKey } = await generateKeyPair('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKey: forge.pki.publicKeyFromPem(publicKey),
    privateKey: forge.pki.privateKeyFromPem(privateKey),
    privateKeyPem: privateKey,
  };
}

function randomSerial() {
  const b = crypto.randomBytes(16);
  b[0] &= 0x7f; // positive
  if (b[0] === 0) b[0] = 1;
  return b.toString('hex');
}

async function createCAPair() {
  const keys = await newKeyPair();
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  const now = Date.now();
  cert.validity.notBefore = new Date(now - 24 * 3600e3);
  cert.validity.notAfter = new Date(now + 10 * 365 * 24 * 3600e3);
  const attrs = [
    { name: 'commonName', value: 'DeadFresh Local CA' },
    { name: 'organizationName', value: 'DeadFresh' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', critical: true, keyCertSign: true, cRLSign: true, digitalSignature: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(cert), key: keys.privateKeyPem };
}

async function systemRoots() {
  for (const p of SYSTEM_BUNDLES) {
    try {
      const txt = await fs.readFile(p, 'utf8');
      if (txt.includes('BEGIN CERTIFICATE')) return txt.trim();
    } catch {}
  }
  return tls.rootCertificates.join('\n');
}

/**
 * Create the CA in `dir` once and reuse it afterwards. Key file mode 0600.
 * @param {string} dir
 * @returns {Promise<{certPath:string, bundlePath:string, keyPath:string, cert:string, key:string}>}
 */
export function ensureCA(dir) {
  const abs = path.resolve(dir);
  let p = pending.get(abs);
  if (!p) {
    p = doEnsureCA(abs).finally(() => pending.delete(abs));
    pending.set(abs, p);
  }
  return p;
}

/** in-process dedupe so concurrent callers never mint two different CAs */
const pending = new Map();

/** Usable CA already on disk? Cert parses, key matches it, not about to expire. */
async function loadCA(certPath, keyPath) {
  try {
    const [cert, key] = await Promise.all([fs.readFile(certPath, 'utf8'), fs.readFile(keyPath, 'utf8')]);
    const c = forge.pki.certificateFromPem(cert);
    const k = forge.pki.privateKeyFromPem(key);
    if (!/** @type {any} */ (c.publicKey).n.equals(k.n)) return null;
    if (c.validity.notAfter.getTime() < Date.now() + 24 * 3600e3) return null;
    return { cert, key };
  } catch {
    return null;
  }
}

/** Cross-process lock (parallel workers may share one CA dir). Stale after 10 s. */
async function withLock(dir, fn) {
  const lock = path.join(dir, LOCK_FILE);
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      await (await fs.open(lock, 'wx', 0o600)).close();
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = await fs.stat(lock);
        if (Date.now() - st.mtimeMs > 10000) { await fs.rm(lock, { force: true }); continue; }
      } catch {}
      if (Date.now() > deadline) throw new Error(`Timed out waiting for the CA lock ${lock}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try { return await fn(); } finally { await fs.rm(lock, { force: true }); }
}

async function doEnsureCA(dir) {
  await fs.mkdir(dir, { recursive: true });
  const certPath = path.join(dir, CERT_FILE);
  const keyPath = path.join(dir, KEY_FILE);
  const bundlePath = path.join(dir, BUNDLE_FILE);
  const { cert, key } = (await loadCA(certPath, keyPath)) || (await withLock(dir, () => createOrLoad(certPath, keyPath)));
  try { await fs.chmod(keyPath, 0o600); } catch {}
  const bundle = `${await systemRoots()}\n\n# DeadFresh Local CA\n${cert.trim()}\n`;
  let existing = null;
  try { existing = await fs.readFile(bundlePath, 'utf8'); } catch {}
  if (existing !== bundle) {
    const tmp = `${bundlePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, bundle);
    await fs.rename(tmp, bundlePath);
  }
  return { certPath, bundlePath, keyPath, cert, key };
}

/** Under the lock: another process may have just created it. */
async function createOrLoad(certPath, keyPath) {
  const loaded = await loadCA(certPath, keyPath);
  if (loaded) return loaded;
  const { cert, key } = await createCAPair();
  // write key first with restrictive mode, atomically (an unlocked reader seeing the new key with
  // the old cert fails the match check in loadCA and waits for the lock)
  const tmpKey = `${keyPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpKey, key, { mode: 0o600 });
  await fs.chmod(tmpKey, 0o600);
  await fs.rename(tmpKey, keyPath);
  const tmpCert = `${certPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpCert, cert);
  await fs.rename(tmpCert, certPath);
  return { cert, key };
}

/**
 * Leaf certificate factory. One key pair shared by every leaf (generated once),
 * one cert per host, cached.
 * @param {{cert:string, key:string}} ca
 */
export function createLeafFactory(ca) {
  const caCert = forge.pki.certificateFromPem(ca.cert);
  const caKey = forge.pki.privateKeyFromPem(ca.key);
  const skiExt = caCert.getExtension('subjectKeyIdentifier');
  const caKeyId = skiExt?.subjectKeyIdentifier
    ? forge.util.hexToBytes(skiExt.subjectKeyIdentifier)
    : caCert.generateSubjectKeyIdentifier().getBytes();
  let leafKeys = null;
  /** @type {Map<string, {cert:string, key:string, context:tls.SecureContext}>} */
  const cache = new Map();

  let leafKeysPromise = null;

  function mint(host) {
    if (!leafKeys) throw new Error('leaf factory not ready: await factory.ready() first');
    const cert = forge.pki.createCertificate();
    cert.publicKey = leafKeys.publicKey;
    cert.serialNumber = randomSerial();
    const now = Date.now();
    cert.validity.notBefore = new Date(now - 24 * 3600e3);
    cert.validity.notAfter = new Date(now + 200 * 24 * 3600e3);
    const cn = host.length <= 64 ? host : 'deadfresh-leaf';
    cert.setSubject([{ name: 'commonName', value: cn }, { name: 'organizationName', value: 'DeadFresh' }]);
    cert.setIssuer(caCert.subject.attributes);
    const altName = net.isIP(host) ? { type: 7, ip: host } : { type: 2, value: host };
    cert.setExtensions([
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', critical: true, digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [altName] },
      { name: 'subjectKeyIdentifier' },
      { name: 'authorityKeyIdentifier', keyIdentifier: caKeyId },
    ]);
    cert.sign(caKey, forge.md.sha256.create());
    const certPem = forge.pki.certificateToPem(cert);
    const entry = {
      cert: certPem,
      key: leafKeys.privateKeyPem,
      context: tls.createSecureContext({ key: leafKeys.privateKeyPem, cert: certPem + ca.cert }),
    };
    return entry;
  }

  return {
    /** Generate the shared leaf key pair (async, off the event loop). */
    ready() {
      leafKeysPromise ??= newKeyPair().then((k) => { leafKeys = k; return this; });
      return leafKeysPromise;
    },
    /** @param {string} host */
    get(host) {
      host = normalizeHost(host);
      let e = cache.get(host);
      if (!e) {
        e = mint(host);
        cache.set(host, e);
      }
      return e;
    },
    /** @param {string} host */
    context(host) {
      return this.get(host).context;
    },
    get size() { return cache.size; },
  };
}

function normalizeHost(h) {
  h = String(h || 'localhost').toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h;
}

/** Sync check helper for tests/tools: does the CA exist in dir? */
export function caExists(dir) {
  return fsSync.existsSync(path.join(dir, CERT_FILE)) && fsSync.existsSync(path.join(dir, KEY_FILE));
}
