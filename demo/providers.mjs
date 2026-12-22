import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const DEFAULT_PRODUCTS = [
  {
    id: 'carrots',
    name: 'Heirloom Carrots',
    farm: 'Meadowbrook Farm',
    unit: '1 lb bunch',
    priceCents: 380,
    stock: 18,
    category: 'Roots',
    tag: 'Picked today',
  },
  {
    id: 'sourdough',
    name: 'Country Sourdough',
    farm: 'Hearth & Rye Bakery',
    unit: '800g loaf',
    priceCents: 750,
    stock: 9,
    category: 'Bakery',
    tag: 'Morning bake',
  },
  {
    id: 'eggs',
    name: 'Pasture-Raised Eggs',
    farm: 'Clover Ridge Hens',
    unit: 'Dozen',
    priceCents: 640,
    stock: 14,
    category: 'Dairy & Eggs',
    tag: 'Local staple',
  },
  {
    id: 'greens',
    name: 'Spring Salad Mix',
    farm: 'Riverbend Greens',
    unit: '6 oz clamshell',
    priceCents: 490,
    stock: 12,
    category: 'Greens',
    tag: 'Washed',
  },
  {
    id: 'apples',
    name: 'Honeycrisp Apples',
    farm: 'Orchard Hill',
    unit: '2 lb bag',
    priceCents: 560,
    stock: 22,
    category: 'Orchard',
    tag: 'Crisp',
  },
  {
    id: 'tomatoes',
    name: 'Sun Gold Tomatoes',
    farm: 'South Slope Greenhouse',
    unit: '1 pint',
    priceCents: 520,
    stock: 11,
    category: 'Greenhouse',
    tag: 'Sweet',
  },
  {
    id: 'cheddar',
    name: 'Aged Farmstead Cheddar',
    farm: 'Valley Creamery',
    unit: '8 oz block',
    priceCents: 840,
    stock: 6,
    category: 'Dairy & Eggs',
    tag: '12-month',
  },
  {
    id: 'honey',
    name: 'Raw Wildflower Honey',
    farm: 'Cedar Creek Apiary',
    unit: '12 oz jar',
    priceCents: 1120,
    stock: 7,
    category: 'Pantry',
    tag: 'Unfiltered',
  },
];

const EMBED_MAP_JS = `(function () {
  var MAP_SVG = [
    '<svg viewBox="0 0 420 210" width="100%" height="100%" role="img" aria-label="Pickup map for Greenfork Co-op Barn at 412 Cedar Ave" xmlns="http://www.w3.org/2000/svg">',
    '  <rect width="420" height="210" rx="10" fill="#eef2e6"/>',
    '  <rect x="24" y="20" width="112" height="72" rx="8" fill="#d9e7cb"/>',
    '  <text x="42" y="60" font-family="system-ui, sans-serif" font-size="11" fill="#466348" font-weight="600">Northside Park</text>',
    '  <rect x="285" y="122" width="110" height="68" rx="8" fill="#e4e8dc"/>',
    '  <path d="M0 108 H420" stroke="#ffffff" stroke-width="14"/>',
    '  <path d="M0 108 H420" stroke="#d5dccb" stroke-width="1" stroke-dasharray="6 5"/>',
    '  <path d="M196 0 V210" stroke="#ffffff" stroke-width="14"/>',
    '  <path d="M332 0 V210" stroke="#ffffff" stroke-width="9"/>',
    '  <path d="M0 176 H420" stroke="#ffffff" stroke-width="8"/>',
    '  <text x="16" y="112" font-family="system-ui, sans-serif" font-size="10" fill="#536153" font-weight="600">CEDAR AVE</text>',
    '  <text x="206" y="24" font-family="system-ui, sans-serif" font-size="10" fill="#536153" font-weight="600">OAK ST</text>',
    '  <text x="342" y="24" font-family="system-ui, sans-serif" font-size="10" fill="#6b776b">RIVER RD</text>',
    '  <rect x="212" y="64" width="64" height="32" rx="5" fill="#234f32" opacity="0.14"/>',
    '  <g transform="translate(244, 78)">',
    '    <circle cx="0" cy="0" r="16" fill="#234f32" opacity="0.18"/>',
    '    <path d="M0 -24 C-9 -24 -15 -17 -15 -9 C-15 2 0 14 0 14 C0 14 15 2 15 -9 C15 -17 9 -24 0 -24 Z" fill="#c65d2e"/>',
    '    <circle cx="0" cy="-10" r="5" fill="#fffdf9"/>',
    '  </g>',
    '  <g transform="translate(268, 44)">',
    '    <rect x="0" y="0" width="134" height="44" rx="7" fill="#fffdf9" stroke="#d4ccb9"/>',
    '    <text x="10" y="18" font-family="Georgia, serif" font-size="12" fill="#1e241e" font-weight="700">Greenfork Barn</text>',
    '    <text x="10" y="34" font-family="system-ui, sans-serif" font-size="10" fill="#5a6358">412 Cedar Ave, Bay B</text>',
    '  </g>',
    '  <g transform="translate(20, 184)">',
    '    <rect x="0" y="-12" width="118" height="20" rx="4" fill="#fffdf9" opacity="0.92"/>',
    '    <circle cx="10" cy="-2" r="4" fill="#3e7b4f"/>',
    '    <text x="20" y="2" font-family="system-ui, sans-serif" font-size="10" fill="#2e4032">Bike rack + loading bay</text>',
    '  </g>',
    '</svg>'
  ].join('\\n');

  function renderMap() {
    var target = document.getElementById('pickup-map-canvas') || document.getElementById('pickup-map');
    if (!target) return;
    target.innerHTML = MAP_SVG;
    target.setAttribute('data-map-loaded', 'true');
    var caption = document.getElementById('pickup-map-caption');
    if (caption && !caption.textContent.trim()) {
      caption.textContent = 'Greenfork Co-op Barn, 412 Cedar Ave (corner of Cedar & Oak). Pull into Bay B.';
    }
  }

  window.MapNest = { render: renderMap };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderMap);
  } else {
    renderMap();
  }
})();
`;

const PIXEL_JS = `(function () {
  var COLLECT_URL = 'https://cdn.statpixel.test/collect';

  function send(eventName, props) {
    try {
      var payload = JSON.stringify({
        event: eventName,
        path: window.location.pathname,
        props: props || {},
        ts: Date.now()
      });
      fetch(COLLECT_URL, {
        method: 'POST',
        mode: 'cors',
        headers: { 'content-type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(function () {});
    } catch (_err) {
      // Analytics is best-effort.
    }
  }

  window.StatPixel = {
    track: send
  };

  send('page_view', { title: document.title });
})();
`;

function resolveHost(req) {
  const raw = req.headers['x-forwarded-host'] || req.headers.host || '';
  const first = String(raw).split(',')[0].trim().toLowerCase();
  return first.replace(/:\d+$/, '');
}

function setCors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, idempotency-key, x-idempotency-key');
  res.setHeader('cross-origin-resource-policy', 'cross-origin');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function headerKey(req) {
  const raw = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

// Paylane only calls webhooks on this machine; it is a stand-in, not a relay.
function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export function signWebhook(body, secret) {
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

export function createProvidersServer(options = {}) {
  const minLatencyMs = options.minLatencyMs ?? 80;
  const maxLatencyMs = options.maxLatencyMs ?? 250;
  const webhookSecret = options.webhookSecret ?? process.env.PAYLANE_WEBHOOK_SECRET ?? 'whsec_greenfork_demo';
  const webhookDelayMs = options.webhookDelayMs ?? 200;

  const state = {
    charges: [],
    chargesByKey: new Map(),
    messages: [],
    messagesByKey: new Map(),
    events: [],
    webhooks: [],
  };

  // Like the real thing, Paylane tells the merchant about a charge on its own,
  // a moment after it happens, whatever became of the HTTP reply.
  function sendWebhook(url, charge) {
    const body = JSON.stringify({ type: 'charge.succeeded', data: charge });
    const delivery = { url, chargeId: charge.id, status: null };
    state.webhooks.push(delivery);
    setTimeout(async () => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'paylane-signature': signWebhook(body, webhookSecret) },
          body,
          signal: AbortSignal.timeout(3000),
        });
        delivery.status = res.status;
        await res.arrayBuffer();
      } catch {
        delivery.status = 'failed';
      }
    }, webhookDelayMs).unref();
  }

  async function maybeDelay() {
    if (maxLatencyMs <= 0) return;
    const span = Math.max(0, maxLatencyMs - minLatencyMs);
    const delay = minLatencyMs + Math.floor(Math.random() * (span + 1));
    await sleep(delay);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && path === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    setCors(res);
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const host = resolveHost(req);
    await maybeDelay();

    // 1. Supplier: api.harvestlink.test
    if (host === 'api.harvestlink.test' && method === 'GET' && path === '/v1/products') {
      sendJson(res, 200, {
        supplier: 'HarvestLink Regional Co-op',
        updatedAt: new Date().toISOString(),
        products: DEFAULT_PRODUCTS,
      });
      return;
    }

    // 2. Payments: api.paylane.test
    if (host === 'api.paylane.test' && method === 'POST' && path === '/v1/charges') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'invalid_json' });
        return;
      }

      const idempotencyKey = headerKey(req);
      if (idempotencyKey && state.chargesByKey.has(idempotencyKey)) {
        sendJson(res, 200, state.chargesByKey.get(idempotencyKey));
        return;
      }

      const amountCents = Number(body.amountCents);
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        sendJson(res, 400, { error: 'invalid_amount', message: 'amountCents must be a positive whole number.' });
        return;
      }

      const charge = {
        id: `ch_${crypto.randomBytes(6).toString('hex')}`,
        amountCents,
        currency: body.currency || 'USD',
        customerName: body.customerName || '',
        orderRef: body.orderRef || '',
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
        status: 'succeeded',
        createdAt: new Date().toISOString(),
      };

      state.charges.push(charge);
      if (idempotencyKey) {
        state.chargesByKey.set(idempotencyKey, charge);
      }
      if (body.webhookUrl && isLoopbackUrl(body.webhookUrl)) {
        sendWebhook(String(body.webhookUrl), charge);
      }

      sendJson(res, 201, charge);
      return;
    }

    // 3. Email: api.postbird.test
    if (host === 'api.postbird.test' && method === 'POST' && path === '/v1/messages') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'invalid_json' });
        return;
      }

      const idempotencyKey = headerKey(req);
      if (idempotencyKey && state.messagesByKey.has(idempotencyKey)) {
        sendJson(res, 202, state.messagesByKey.get(idempotencyKey));
        return;
      }

      const message = {
        id: `msg_${crypto.randomBytes(6).toString('hex')}`,
        to: body.to || '',
        subject: body.subject || '',
        orderNumber: body.orderNumber || '',
        status: 'accepted',
        acceptedAt: new Date().toISOString(),
      };
      state.messages.push(message);
      if (idempotencyKey) state.messagesByKey.set(idempotencyKey, message);
      sendJson(res, 202, message);
      return;
    }

    // 4. Maps: tiles.mapnest.test
    if (host === 'tiles.mapnest.test' && method === 'GET' && path === '/embed.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(EMBED_MAP_JS),
      });
      res.end(EMBED_MAP_JS);
      return;
    }

    // 5. Analytics: cdn.statpixel.test
    if (host === 'cdn.statpixel.test' && method === 'GET' && path === '/pixel.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(PIXEL_JS),
      });
      res.end(PIXEL_JS);
      return;
    }

    if (host === 'cdn.statpixel.test' && method === 'POST' && path === '/collect') {
      try {
        const body = await readJsonBody(req);
        state.events.push({ ...body, receivedAt: new Date().toISOString() });
      } catch {
        // Ignore malformed analytics beacon.
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'not_found', host, path });
  });

  return { server, state };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PROVIDERS_PORT || 4010);
  const { server } = createProvidersServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Greenfork stand-in providers listening on http://127.0.0.1:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
