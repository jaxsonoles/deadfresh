// Project inspection, draft config and `deadfresh init`.
// Never reads .env files with values. Only *example* env files, and only key names.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE } from './config.mjs';

export const BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'deadfresh.mjs');

const ENV_EXAMPLES = ['.env.example', '.env.sample', '.env.template', '.env.dist', 'env.example', 'example.env', '.env.defaults'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.output', '.deadfresh', 'coverage',
  'venv', '.venv', 'env', '__pycache__', '.tox', 'vendor', 'target', '.cache', '.turbo', '.vercel', 'public', 'static', 'test', 'tests', '__tests__', 'e2e', 'fixtures']);
const SRC_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.vue', '.svelte', '.astro', '.py', '.rb', '.go', '.php', '.html']);
const MAX_FILES = 4000;
const MAX_BYTES = 400_000;

/** Hosts that show up as https:// literals but are never called at runtime. */
const NOISE_HOSTS = [/(^|\.)w3\.org$/, /(^|\.)schema\.org$/, /(^|\.)example\.(com|org|net)$/, /(^|\.)localhost$/, /^127\./, /^0\.0\.0\.0$/,
  /(^|\.)github\.com$/, /(^|\.)githubusercontent\.com$/, /(^|\.)npmjs\.(com|org)$/, /(^|\.)mozilla\.org$/, /(^|\.)json-schema\.org$/,
  /(^|\.)reactjs\.org$/, /(^|\.)react\.dev$/, /(^|\.)nextjs\.org$/, /(^|\.)vercel\.com$/, /(^|\.)python\.org$/, /(^|\.)djangoproject\.com$/,
  /(^|\.)opensource\.org$/, /(^|\.)wikipedia\.org$/, /(^|\.)stackoverflow\.com$/, /(^|\.)apache\.org$/, /(^|\.)ietf\.org$/, /(^|\.)purl\.org$/,
  /(^|\.)xmlns\.com$/, /(^|\.)ogp\.me$/, /(^|\.)tailwindcss\.com$/, /(^|\.)typescriptlang\.org$/, /(^|\.)nodejs\.org$/, /(^|\.)eslint\.org$/,
  /(^|\.)apple\.com$/, /^docs\./, /(^|\.)readthedocs\.io$/, /(^|\.)test$/, /(^|\.)invalid$/, /(^|\.)local$/];

/** Well-known SDK packages and the host they call. [package, host, role] */
const SDKS = [
  ['stripe', 'api.stripe.com', 'payments'], ['@stripe/stripe-js', 'js.stripe.com', 'payments'], ['braintree', 'api.braintreegateway.com', 'payments'],
  ['@paypal/checkout-server-sdk', 'api-m.paypal.com', 'payments'], ['@paypal/paypal-js', 'www.paypal.com', 'payments'], ['square', 'connect.squareup.com', 'payments'],
  ['@adyen/api-library', 'checkout-test.adyen.com', 'payments'], ['@lemonsqueezy/lemonsqueezy.js', 'api.lemonsqueezy.com', 'payments'], ['@paddle/paddle-node-sdk', 'api.paddle.com', 'payments'],
  ['@sendgrid/mail', 'api.sendgrid.com', 'email'], ['resend', 'api.resend.com', 'email'], ['postmark', 'api.postmarkapp.com', 'email'],
  ['mailgun.js', 'api.mailgun.net', 'email'], ['@mailchimp/mailchimp_transactional', 'mandrillapp.com', 'email'], ['@aws-sdk/client-ses', 'email.us-east-1.amazonaws.com', 'email'],
  ['twilio', 'api.twilio.com', 'other'], ['openai', 'api.openai.com', 'ai'], ['@anthropic-ai/sdk', 'api.anthropic.com', 'ai'],
  ['@google/genai', 'generativelanguage.googleapis.com', 'ai'], ['@google/generative-ai', 'generativelanguage.googleapis.com', 'ai'], ['@mistralai/mistralai', 'api.mistral.ai', 'ai'],
  ['groq-sdk', 'api.groq.com', 'ai'], ['cohere-ai', 'api.cohere.com', 'ai'], ['replicate', 'api.replicate.com', 'ai'],
  ['@aws-sdk/client-s3', 's3.amazonaws.com', 'cdn'], ['@supabase/supabase-js', '*.supabase.co', 'orders'], ['firebase', 'firestore.googleapis.com', 'orders'],
  ['@clerk/nextjs', 'api.clerk.com', 'auth'], ['@clerk/clerk-sdk-node', 'api.clerk.com', 'auth'], ['@clerk/backend', 'api.clerk.com', 'auth'], ['auth0', '*.auth0.com', 'auth'],
  ['@auth0/nextjs-auth0', '*.auth0.com', 'auth'], ['@sentry/node', '*.ingest.sentry.io', 'analytics'], ['@sentry/browser', '*.ingest.sentry.io', 'analytics'],
  ['@sentry/nextjs', '*.ingest.sentry.io', 'analytics'], ['@sentry/react', '*.ingest.sentry.io', 'analytics'], ['posthog-js', 'us.i.posthog.com', 'analytics'], ['posthog-node', 'us.i.posthog.com', 'analytics'],
  ['mixpanel', 'api.mixpanel.com', 'analytics'], ['mixpanel-browser', 'api-js.mixpanel.com', 'analytics'], ['@segment/analytics-node', 'api.segment.io', 'analytics'],
  ['@amplitude/analytics-browser', 'api2.amplitude.com', 'analytics'], ['algoliasearch', '*.algolia.net', 'other'], ['mapbox-gl', 'api.mapbox.com', 'maps'],
  ['@googlemaps/js-api-loader', 'maps.googleapis.com', 'maps'], ['@googlemaps/google-maps-services-js', 'maps.googleapis.com', 'maps'], ['@vis.gl/react-google-maps', 'maps.googleapis.com', 'maps'],
  ['leaflet', 'tile.openstreetmap.org', 'maps'], ['@shopify/shopify-api', '*.myshopify.com', 'orders'], ['@pusher/push-notifications-server', '*.pushnotifications.pusher.com', 'other'],
  ['pusher', 'api.pusherapp.com', 'other'], ['ably', 'rest.ably.io', 'other'], ['@upstash/redis', '*.upstash.io', 'other'], ['@vercel/blob', 'blob.vercel-storage.com', 'cdn'],
  ['cloudinary', 'api.cloudinary.com', 'cdn'], ['uploadthing', 'uploadthing.com', 'cdn'],
];
const PY_SDKS = [
  ['stripe', 'api.stripe.com', 'payments'], ['braintree', 'api.braintreegateway.com', 'payments'], ['sendgrid', 'api.sendgrid.com', 'email'], ['resend', 'api.resend.com', 'email'],
  ['postmarker', 'api.postmarkapp.com', 'email'], ['twilio', 'api.twilio.com', 'other'], ['openai', 'api.openai.com', 'ai'], ['anthropic', 'api.anthropic.com', 'ai'],
  ['google-genai', 'generativelanguage.googleapis.com', 'ai'], ['google-generativeai', 'generativelanguage.googleapis.com', 'ai'], ['boto3', 's3.amazonaws.com', 'cdn'],
  ['supabase', '*.supabase.co', 'orders'], ['sentry-sdk', '*.ingest.sentry.io', 'analytics'], ['posthog', 'us.i.posthog.com', 'analytics'], ['mixpanel', 'api.mixpanel.com', 'analytics'],
  ['googlemaps', 'maps.googleapis.com', 'maps'], ['algoliasearch', '*.algolia.net', 'other'], ['cloudinary', 'api.cloudinary.com', 'cdn'], ['paypalrestsdk', 'api-m.paypal.com', 'payments'],
];
/** Env key prefixes that hint at a provider. */
const ENV_HINTS = [[/^STRIPE_/, 'api.stripe.com', 'payments'], [/^SENDGRID_/, 'api.sendgrid.com', 'email'], [/^RESEND_/, 'api.resend.com', 'email'],
  [/^POSTMARK_/, 'api.postmarkapp.com', 'email'], [/^MAILGUN_/, 'api.mailgun.net', 'email'], [/^TWILIO_/, 'api.twilio.com', 'other'], [/^OPENAI_/, 'api.openai.com', 'ai'],
  [/^ANTHROPIC_/, 'api.anthropic.com', 'ai'], [/^(GEMINI|GOOGLE_AI|GOOGLE_GENAI)_/, 'generativelanguage.googleapis.com', 'ai'], [/^(GOOGLE_MAPS|NEXT_PUBLIC_GOOGLE_MAPS)_/, 'maps.googleapis.com', 'maps'],
  [/MAPBOX/, 'api.mapbox.com', 'maps'], [/^PAYPAL_/, 'api-m.paypal.com', 'payments'], [/^SENTRY_/, '*.ingest.sentry.io', 'analytics'], [/POSTHOG/, 'us.i.posthog.com', 'analytics'],
  [/^ALGOLIA_/, '*.algolia.net', 'other'], [/SUPABASE/, '*.supabase.co', 'orders'], [/^CLERK_/, 'api.clerk.com', 'auth'], [/^AUTH0_/, '*.auth0.com', 'auth']];

const ROLE_WORDS = [['payments', /stripe|paypal|braintree|adyen|square|pay|checkout|billing|klarna|paddle|lemonsqueezy/],
  ['email', /mail|sendgrid|postmark|resend|smtp|ses\./], ['maps', /maps|mapbox|geo|openstreetmap|tile/],
  ['analytics', /analytics|segment|mixpanel|posthog|amplitude|sentry|datadog|plausible|hotjar|telemetry|metrics|track/],
  ['auth', /auth|clerk|login|identity|okta|oauth|accounts\./], ['orders', /order|inventory|shop|cart|supabase|firestore|warehouse|fulfil/],
  ['cdn', /cdn|static|assets|images|fonts|cloudinary|s3\.|storage|blob/], ['ai', /openai|anthropic|generativelanguage|mistral|groq|cohere|replicate|\bai\b|llm/]];

/** Fallback role guess; the runner's roles.mjs is preferred when present. */
export function guessRoleLocal(host) {
  const h = String(host).toLowerCase();
  for (const [role, re] of ROLE_WORDS) if (re.test(h)) return role;
  return 'other';
}

async function roleGuesser() {
  try { const m = await import('./runner/roles.mjs'); if (typeof m.guessRole === 'function') return m.guessRole; } catch { /* not there yet */ }
  return guessRoleLocal;
}

function readText(p, max = MAX_BYTES) {
  try { const st = statSync(p); if (!st.isFile() || st.size > max) return null; return readFileSync(p, 'utf8'); } catch { return null; }
}
function readJson(p) { const t = readText(p); if (t == null) return null; try { return JSON.parse(t); } catch { return null; } }

/** True for any env file that may hold real values. We never open these. */
export function isSecretEnvFile(name) {
  return /^\.env($|\.)/i.test(name) && !ENV_EXAMPLES.includes(name.toLowerCase()) || /\.env$/i.test(name) && !ENV_EXAMPLES.includes(name.toLowerCase());
}

/** Key names from an env example file. Values are discarded line by line. */
export function envKeyNames(text) {
  const keys = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) keys.push(m[1]);
  }
  return [...new Set(keys)];
}

function* walk(dir, depth = 0, state = { n: 0 }) {
  if (depth > 8 || state.n > MAX_FILES) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (state.n > MAX_FILES) return;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      yield* walk(path.join(dir, e.name), depth + 1, state);
    } else if (e.isFile()) {
      if (e.name.startsWith('.env') || /\.env$/i.test(e.name)) continue; // never read env files during the source scan
      if (/\.(test|spec)\.[a-z]+$/.test(e.name) || /\.min\.js$/.test(e.name)) continue;
      if (!SRC_EXT.has(path.extname(e.name))) continue;
      state.n++;
      yield path.join(dir, e.name);
    }
  }
}

const URL_RE = /https?:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::\d+)?/gi;

function isNoise(host) { return NOISE_HOSTS.some((re) => re.test(host)) || /^\d+\.\d+\.\d+\.\d+$/.test(host); }

function parseRequirements(text) {
  return String(text).split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
    .map((l) => l.split(/[<>=!~\[;\s]/)[0].toLowerCase()).filter(Boolean);
}

function parsePyproject(text) {
  const deps = new Set();
  const t = String(text);
  for (const m of t.matchAll(/dependencies\s*=\s*\[([\s\S]*?)\]/g)) {
    for (const d of m[1].matchAll(/["']([A-Za-z0-9_.-]+)/g)) deps.add(d[1].toLowerCase());
  }
  const poetry = /\[tool\.poetry\.dependencies\]([\s\S]*?)(\n\[|$)/.exec(t);
  if (poetry) for (const m of poetry[1].matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)) deps.add(m[1].toLowerCase());
  deps.delete('python');
  return [...deps];
}

function composeInfo(text) {
  const services = []; const ports = [];
  let inServices = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^services:\s*$/.test(line)) { inServices = true; continue; }
    if (/^\S/.test(line)) inServices = false;
    const s = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (inServices && s) services.push(s[1]);
    const p = /^\s*-\s*["']?(?:[\d.]+:)?(\d{2,5}):(\d{2,5})/.exec(line);
    if (p) ports.push(Number(p[1]));
  }
  return { services, ports };
}

const FRAMEWORK_PORTS = { next: 3000, nuxt: 3000, '@remix-run/dev': 3000, vite: 5173, '@sveltejs/kit': 5173, astro: 4321, express: 3000, fastify: 3000, koa: 3000, hono: 3000, '@nestjs/core': 3000, 'react-scripts': 3000, '@angular/core': 4200 };

/**
 * Inspect a project folder.
 * @param {string} dir absolute project dir
 */
export async function inspectProject(dir) {
  const guessRole = await roleGuesser();
  const info = { dir, name: path.basename(dir), stack: [], start: null, port: null, readsPortEnv: false, ready: '/', hosts: [], envKeys: [], envFiles: [], compose: null, notes: [] };
  const hostMap = new Map();
  const addHost = (host, why, role) => {
    host = host.toLowerCase();
    if (isNoise(host)) return;
    const h = hostMap.get(host) || { host, role: role || guessRole(host), why: [] };
    if (role && h.role === 'other') h.role = role;
    if (!h.why.includes(why) && h.why.length < 3) h.why.push(why);
    hostMap.set(host, h);
  };

  const pkg = readJson(path.join(dir, 'package.json'));
  let deps = {};
  if (pkg) {
    info.stack.push('node');
    if (pkg.name) info.name = pkg.name;
    deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const scripts = pkg.scripts || {};
    const pm = existsSync(path.join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(path.join(dir, 'yarn.lock')) ? 'yarn' : existsSync(path.join(dir, 'bun.lockb')) || existsSync(path.join(dir, 'bun.lock')) ? 'bun' : 'npm';
    const run = (s) => (pm === 'npm' ? (s === 'start' ? 'npm start' : `npm run ${s}`) : `${pm} ${s}`);
    for (const fw of Object.keys(FRAMEWORK_PORTS)) if (deps[fw]) { info.stack.push(fw); info.port ??= FRAMEWORK_PORTS[fw]; }
    if (deps.next) info.start = scripts.dev ? `${run('dev')} -- -p {port}`.replace(`${pm} dev -- `, `${pm} dev `) : 'npx next dev -p {port}';
    else if (deps.vite || deps['@sveltejs/kit'] || deps.astro) info.start = scripts.dev ? `${run('dev')} -- --port {port} --strictPort`.replace(`${pm} dev -- `, `${pm} dev `) : 'npx vite --port {port} --strictPort';
    else if (scripts.start) info.start = run('start');
    else if (scripts.dev) info.start = run('dev');
    else if (pkg.main) info.start = `node ${pkg.main}`;
    if (info.start && pm === 'npm' && info.start.startsWith('npm run dev -- ')) info.notes.push('npm passes the flags after -- to your dev script.');
    const scriptText = `${scripts.start || ''} ${scripts.dev || ''}`;
    const sp = /(?:--port[ =]|-p\s+|PORT=)(\d{2,5})/.exec(scriptText);
    if (sp) info.port = Number(sp[1]);
    for (const [name, host, role] of SDKS) if (deps[name]) addHost(host, `package ${name}`, role);
  }

  const reqText = readText(path.join(dir, 'requirements.txt'));
  const pyText = readText(path.join(dir, 'pyproject.toml'));
  const pyDeps = [...(reqText ? parseRequirements(reqText) : []), ...(pyText ? parsePyproject(pyText) : [])];
  if (reqText || pyText) {
    info.stack.push('python');
    if (pyText) { const n = /^\s*name\s*=\s*["']([^"']+)/m.exec(pyText); if (n && !pkg) info.name = n[1]; }
    const has = (d) => pyDeps.includes(d);
    if (has('django') && existsSync(path.join(dir, 'manage.py'))) { info.stack.push('django'); info.start ??= 'python manage.py runserver 127.0.0.1:{port} --noreload'; info.port ??= 8000; }
    else if (has('fastapi') || has('uvicorn')) {
      info.stack.push('fastapi');
      const mod = ['main.py', 'app.py', 'app/main.py', 'src/main.py'].find((f) => /FastAPI\s*\(/.test(readText(path.join(dir, f)) || ''));
      info.start ??= `uvicorn ${(mod || 'main.py').replace(/\.py$/, '').replace(/\//g, '.')}:app --host 127.0.0.1 --port {port}`; info.port ??= 8000;
    } else if (has('flask')) { info.stack.push('flask'); info.start ??= 'flask run --host 127.0.0.1 --port {port}'; info.port ??= 5000; }
    for (const [name, host, role] of PY_SDKS) if (has(name)) addHost(host, `package ${name}`, role);
  }

  for (const f of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    const t = readText(path.join(dir, f));
    if (t) {
      info.compose = { file: f, ...composeInfo(t) };
      info.notes.push(`${f} found (${info.compose.services.join(', ') || 'no services parsed'}). DeadFresh needs the app process itself to use its proxy, so start the web app directly and keep databases in compose.`);
      if (!info.port && info.compose.ports.length) info.port = info.compose.ports[0];
      break;
    }
  }

  // Env example files: key names only.
  for (const name of ENV_EXAMPLES) {
    const t = readText(path.join(dir, name));
    if (t == null) continue;
    info.envFiles.push(name);
    for (const k of envKeyNames(t)) if (!info.envKeys.includes(k)) info.envKeys.push(k);
  }
  for (const k of info.envKeys) for (const [re, host, role] of ENV_HINTS) if (re.test(k)) addHost(host, `env ${k}`, role);
  let secretEnv = [];
  try { secretEnv = readdirSync(dir).filter((n) => isSecretEnvFile(n)); } catch { /* ignore */ }
  if (secretEnv.length) info.notes.push(`Found ${secretEnv.join(', ')}. DeadFresh did not open ${secretEnv.length > 1 ? 'them' : 'it'}. Your app still reads ${secretEnv.length > 1 ? 'them' : 'it'} when it starts.`);

  // Source scan for https:// literals and PORT handling.
  let portLiteral = null;
  for (const file of walk(dir)) {
    const text = readText(file);
    if (!text) continue;
    const rel = path.relative(dir, file);
    if (/process\.env\.PORT|os\.environ(?:\.get)?\(?\[?["']PORT|getenv\(["']PORT/.test(text)) info.readsPortEnv = true;
    const lp = /\.listen\(\s*(\d{2,5})\b|port\s*[:=]\s*(\d{4,5})\b/.exec(text);
    if (lp && !portLiteral) portLiteral = Number(lp[1] || lp[2]);
    URL_RE.lastIndex = 0;
    for (const m of text.matchAll(URL_RE)) addHost(m[1], rel);
    const ready = /["'`](\/(?:healthz?|health-check|status|ready|readyz|api\/health))["'`]/.exec(text);
    if (ready && info.ready === '/') info.ready = ready[1];
  }
  if (!info.port && portLiteral) info.port = portLiteral;
  if (!info.start) {
    const entry = ['server.mjs', 'server.js', 'index.mjs', 'index.js', 'app.mjs', 'app.js', 'app/server.mjs', 'app/server.js', 'src/server.mjs', 'src/server.js', 'src/index.mjs', 'src/index.js']
      .find((f) => existsSync(path.join(dir, f)));
    if (entry) { info.start = `node ${entry}`; if (!info.stack.includes('node')) info.stack.push('node'); }
  }
  if (info.start && !info.start.includes('{port}') && !info.readsPortEnv && info.port) info.fixedPort = info.port;

  info.hosts = [...hostMap.values()].sort((a, b) => (a.role === 'other') - (b.role === 'other') || a.host.localeCompare(b.host)).slice(0, 25);
  if (!info.start) info.notes.push('Could not tell how to start the app. Set start in the config.');
  return info;
}

const q = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Draft deadfresh.config.mjs source from inspectProject() output. */
export function draftConfig(info) {
  const roles = info.hosts.filter((h) => !h.host.includes('*')).slice(0, 12);
  const writeHosts = info.hosts.filter((h) => ['payments', 'email', 'orders'].includes(h.role) && !h.host.includes('*'));
  const lines = [];
  lines.push('// DeadFresh config. Docs: docs/ARCHITECTURE.md in the deadfresh package.');
  lines.push('// Draft written by `deadfresh init`. Check start, url and the journey before the first run.');
  lines.push('export default {');
  lines.push(`  name: ${q(info.name)},`);
  lines.push(`  start: ${q(info.start || 'npm start')},${info.start ? '' : ' // TODO: the command that starts your app'}`);
  if (info.fixedPort) {
    lines.push(`  url: 'http://127.0.0.1:${info.fixedPort}',`);
    lines.push(`  port: ${info.fixedPort}, // the app seems to use a fixed port. If it reads PORT, remove this line to run cases in parallel`);
  } else {
    lines.push("  url: 'http://127.0.0.1:{port}', // {port} is a free port, also passed to the app as PORT");
  }
  lines.push(`  ready: ${q(info.ready)},`);
  lines.push('  // setup: \'npm run db:reset\', // runs before every app start so each case begins clean');
  if (info.envKeys.length) lines.push(`  // env: { }, // your app's env example lists: ${info.envKeys.slice(0, 12).join(', ')}${info.envKeys.length > 12 ? ', ...' : ''}`);
  lines.push('  // Real hosts that may receive POST/PUT/PATCH/DELETE. DeadFresh blocks writes to every other real host,');
  lines.push('  // because it deliberately double-submits. Prefer upstreams to a sandbox or a local stand-in.');
  lines.push(`  allowWrites: [],${writeHosts.length ? ` // only if you use a test account: ${writeHosts.map((h) => q(h.host)).join(', ')}` : ''}`);
  lines.push("  upstreams: { /* 'api.stripe.com': 'http://127.0.0.1:12111' */ },");
  if (roles.length) {
    lines.push('  hosts: {');
    lines.push('    ignore: [],');
    lines.push('    roles: {');
    for (const h of roles) lines.push(`      ${q(h.host)}: ${q(h.role)}, // ${h.why.join(', ')}`);
    lines.push('    },');
    lines.push('  },');
  }
  lines.push("  faults: ['down', 'hang', 'error', 'garbage', 'ghost'],");
  lines.push('  patience: 8000,');
  lines.push('  journeys: [{');
  lines.push("    name: 'Main journey',");
  lines.push('    async run({ page, step, keep }) {');
  lines.push("      await step('Open the home page', async () => {");
  lines.push("        await page.goto('/');");
  lines.push("        await page.locator('body').waitFor();");
  lines.push('      });');
  lines.push('      // TODO: the steps a real customer takes that touch outside services. For example:');
  lines.push("      // keep('cart', () => page.getByTestId('cart-count').innerText());");
  lines.push("      // await step('Pay', async () => {");
  lines.push("      //   await page.getByRole('button', { name: 'Pay' }).click();");
  lines.push("      //   await page.getByText('Order confirmed').waitFor();");
  lines.push('      // }, { retry: true });');
  lines.push('    },');
  lines.push('  }],');
  lines.push('};');
  return lines.join('\n') + '\n';
}

export const JOURNEY_GUIDE = `How to write a journey
- A journey is what one customer does, start to finish: open, browse, add to cart, pay, see confirmation. Pick the flows that call outside services.
- Wrap each user action in step('Plain name', async () => {...}). End every step by waiting for what the user should see next (getByText(...).waitFor()), so a broken host shows up as a failed step. Scroll to things below the fold (locator.scrollIntoViewIfNeeded()), or the clip will not show them.
- Use Playwright user-facing locators: getByRole, getByText, getByLabel, getByTestId. page.goto('/') is relative to url.
- Add { retry: true } to steps an impatient user would press twice (Pay, Submit, Send). This is how double charges are found.
- keep('name', () => read a value) records state that must survive a failure and a reload, such as a cart count or a draft.
- Writes to real hosts are blocked unless listed in allowWrites. Point payment and email hosts at a sandbox or stand-in with upstreams.
- Then: deadfresh_discover to see which hosts the journey touches, then deadfresh_rehearse.`;

/**
 * Inspect and optionally write a draft config. Never overwrites.
 * @param {string} dir
 * @param {{write?: boolean}} [opts]
 */
export async function setupProject(dir, { write = false } = {}) {
  const info = await inspectProject(dir);
  const configPath = path.join(dir, CONFIG_FILE);
  const exists = existsSync(configPath);
  const source = draftConfig(info);
  let written = null;
  if (write && !exists) { writeFileSync(configPath, source); written = configPath; }
  return { info, configPath, exists, written, source, guide: JOURNEY_GUIDE };
}

/** Add `.deadfresh/` to .gitignore if missing. Returns true when changed. */
export function ensureGitignore(dir) {
  const p = path.join(dir, '.gitignore');
  const cur = existsSync(p) ? readFileSync(p, 'utf8') : '';
  if (cur.split(/\r?\n/).some((l) => /^\/?\.deadfresh\/?$/.test(l.trim()))) return false;
  appendFileSync(p, `${cur && !cur.endsWith('\n') ? '\n' : ''}.deadfresh/\n`);
  return true;
}

/** One-line MCP install commands. */
export function mcpInstallText(binPath = BIN_PATH) {
  const json = JSON.stringify({ mcpServers: { deadfresh: { command: 'node', args: [binPath, 'mcp'] } } }, null, 2);
  return [`Claude Code:  claude mcp add deadfresh -- node ${binPath} mcp`,
    `Codex:        codex mcp add deadfresh -- node ${binPath} mcp`,
    `Other clients (Cursor, Antigravity, T3 Code), add to mcp.json:\n${json}`].join('\n');
}

/** `deadfresh init` */
export async function init(dir) {
  const res = await setupProject(dir, { write: true });
  const gitignore = ensureGitignore(dir);
  return { ...res, gitignore, mcp: mcpInstallText() };
}
