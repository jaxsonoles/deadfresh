import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const SUPPLIER_ORIGIN = 'https://api.harvestlink.test';
const PAYMENTS_ORIGIN = 'https://api.paylane.test';
const EMAIL_ORIGIN = 'https://api.postbird.test';

const CATALOGUE_FILE = path.join(__dirname, 'catalogue.json');

const SLOT_LABELS = {
  'today-16': 'Today, 4:00 PM - 5:30 PM',
  'today-17': 'Today, 5:30 PM - 7:00 PM',
  'tomorrow-10': 'Tomorrow, 10:00 AM - 12:00 PM',
};

const LOGO_SVG = `<svg viewBox="0 0 28 28" width="22" height="22" aria-hidden="true">
  <path d="M9 5 V12 C9 14.5 11 16 13.5 16 H14 V23" stroke="#fffdf8" stroke-width="2.2" stroke-linecap="round" fill="none"/>
  <path d="M13 5 V12" stroke="#fffdf8" stroke-width="2.2" stroke-linecap="round"/>
  <path d="M17 5 V10" stroke="#fffdf8" stroke-width="2.2" stroke-linecap="round"/>
  <path d="M15 16 C18 11 23 10 24 12 C23 16 19 18 15 17 Z" fill="#9bd3a4"/>
</svg>`;

const FAVICON = encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#234f32"/><path d="M17 10 C21 5 27 6 27 9 C25 13 21 14 17 13 Z" fill="#9bd3a4"/><path d="M11 7 V15 C11 17 13 18 15 18 V26" stroke="#fffdf8" stroke-width="2.4" fill="none" stroke-linecap="round"/></svg>'
);

function formatClock(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function isValidProductList(list) {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.every(
    (p) =>
      p &&
      typeof p === 'object' &&
      typeof p.id === 'string' &&
      p.id.length > 0 &&
      typeof p.name === 'string' &&
      p.name.length > 0 &&
      typeof p.priceCents === 'number' &&
      Number.isFinite(p.priceCents) &&
      p.priceCents > 0 &&
      typeof p.stock === 'number' &&
      Number.isFinite(p.stock) &&
      p.stock >= 0
  );
}

function loadSavedCatalogue() {
  const saved = JSON.parse(fs.readFileSync(CATALOGUE_FILE, 'utf8'));
  if (!isValidProductList(saved.products)) throw new Error(`${CATALOGUE_FILE} has no usable products`);
  return { products: saved.products, savedAt: String(saved.savedAt || 'earlier today') };
}

function renderLayout({ title, page, mode, bodyHtml }) {
  const headScripts =
    mode === 'fragile'
      ? [
          '  <script src="https://cdn.statpixel.test/pixel.js"></script>',
          page === 'checkout' ? '  <script src="https://tiles.mapnest.test/embed.js"></script>' : '',
        ]
          .filter(Boolean)
          .join('\n')
      : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | Greenfork Co-op</title>
  <link rel="icon" href="data:image/svg+xml,${FAVICON}">
  <link rel="stylesheet" href="/styles.css">
${headScripts}
</head>
<body data-mode="${mode}" data-page="${page}">
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/">
        <span class="brand-mark">${LOGO_SVG}</span>
        <span>
          <span class="brand-name">Greenfork Co-op</span>
          <span class="brand-sub">Member-owned on Cedar Ave since 1979</span>
        </span>
      </a>
      <nav class="nav" aria-label="Main navigation">
        <a class="nav-link${page === 'shop' ? ' active' : ''}" href="/" data-testid="nav-shop">Shop</a>
        <a class="nav-link${page === 'cart' ? ' active' : ''}" href="/cart" data-testid="nav-cart">
          Cart <span class="cart-badge" data-testid="cart-count">0</span>
        </a>
        <a class="nav-link${page === 'checkout' ? ' active' : ''}" href="/checkout" data-testid="nav-checkout">Checkout</a>
      </nav>
    </div>
  </header>
  <main class="page">
${bodyHtml}
  </main>
  <script src="/app.js"></script>
</body>
</html>`;
}

function renderShopPage(mode) {
  return renderLayout({
    title: 'Weekly Harvest',
    page: 'shop',
    mode,
    bodyHtml: `
    <div class="shop-header">
      <div>
        <h1 class="page-title">This Week's Harvest</h1>
        <p class="page-lead">Grown and baked within 60 miles of the barn. Order by 2 PM for same-day pickup.</p>
      </div>
      <div class="pickup-pill">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M3 11 L12 4 L21 11 V20 H3 Z" fill="#b6452c"/><path d="M9 20 V14 H15 V20" fill="#fff6ea"/><path d="M9 14 L15 20 M15 14 L9 20" stroke="#b6452c" stroke-width="1.2"/><path d="M3 11 L12 4 L21 11" stroke="#7d2c1b" stroke-width="1.6" fill="none" stroke-linejoin="round"/></svg>
        <span>Pickup today 4:00 to 7:00 PM at the red barn, 412 Cedar Ave</span>
      </div>
    </div>

    <div id="shop-banner" class="banner" role="alert" hidden></div>

    <div id="shop-loading" class="loading-box" role="status" aria-busy="true">
      <span class="spinner" aria-hidden="true"></span>
      <span>Loading this week's harvest...</span>
    </div>

    <section id="product-grid" class="product-grid" aria-label="Available produce"></section>
    `,
  });
}

function renderCartPage(mode) {
  return renderLayout({
    title: 'Your Cart',
    page: 'cart',
    mode,
    bodyHtml: `
    <div class="shop-header">
      <div>
        <h1 class="page-title">Your Co-op Cart</h1>
        <p class="page-lead">Review your basket before choosing a pickup window.</p>
      </div>
    </div>

    <div id="cart-empty" class="card empty-state" hidden>
      <h2 class="card-title">Your basket is empty</h2>
      <p>Add seasonal produce or baked goods from this week's harvest to start an order.</p>
      <a class="btn btn-primary" href="/">Browse this week's harvest</a>
    </div>

    <div id="cart-content" class="two-col" hidden>
      <section class="card">
        <h2 class="card-title">Basket items</h2>
        <div id="cart-items" class="cart-list"></div>
      </section>
      <aside class="card">
        <h2 class="card-title">Order summary</h2>
        <div id="cart-summary"></div>
        <div class="actions-row">
          <a class="btn btn-primary btn-lg" href="/checkout">Proceed to checkout</a>
          <a class="btn btn-secondary btn-lg" href="/">Continue shopping</a>
        </div>
      </aside>
    </div>
    `,
  });
}

function renderCheckoutPage(mode) {
  const mapBlock =
    mode === 'hardened'
      ? `
          <div class="map-box" id="pickup-map">
            <div id="pickup-map-canvas" class="map-fallback"><span class="map-fallback-label">412 Cedar Ave, Bay B</span></div>
          </div>
          <div class="address-block">
            <strong>Greenfork Co-op Barn</strong>
            412 Cedar Ave, Northside (corner of Cedar &amp; Oak)
            <p class="address-note">Pull into the Cedar Ave loading bay (Bay B) or use the bike rack beside the red barn door. Open 4:00 PM - 7:00 PM.</p>
          </div>
        `
      : `
          <div class="map-box" id="pickup-map">
            <div id="pickup-map-canvas" class="map-placeholder">
              <span class="spinner" aria-hidden="true"></span>
              <span>Loading pickup map...</span>
            </div>
          </div>
          <p id="pickup-map-caption" class="address-note"></p>
        `;

  return renderLayout({
    title: 'Checkout',
    page: 'checkout',
    mode,
    bodyHtml: `
    <div class="shop-header">
      <div>
        <h1 class="page-title">Checkout &amp; Pickup</h1>
        <p class="page-lead">Reserve your pickup window at the Northside barn.</p>
      </div>
    </div>

    <div id="checkout-empty" class="card empty-state" hidden>
      <h2 class="card-title">Nothing in your cart yet</h2>
      <p>Pick a few items from this week's harvest before checking out.</p>
      <a class="btn btn-primary" href="/">Return to the shop</a>
    </div>

    <div id="checkout-layout" class="two-col" hidden>
      <section class="card">
        <h2 class="card-title">Your details &amp; pickup slot</h2>
        <div id="checkout-banner" class="banner" role="alert" hidden></div>
        <form id="checkout-form" novalidate>
          <div class="form-field">
            <label for="customer-name">Your name</label>
            <input id="customer-name" name="customerName" type="text" autocomplete="name" placeholder="Maya Lin" required>
          </div>
          <div class="form-field">
            <label for="customer-email">Email for receipt</label>
            <input id="customer-email" name="email" type="email" autocomplete="email" placeholder="maya@example.com" required>
          </div>
          <div class="form-field">
            <label for="pickup-slot">Pickup slot</label>
            <select id="pickup-slot" name="pickupSlot">
              <option value="today-16">Today, 4:00 PM - 5:30 PM</option>
              <option value="today-17">Today, 5:30 PM - 7:00 PM</option>
              <option value="tomorrow-10">Tomorrow, 10:00 AM - 12:00 PM</option>
            </select>
          </div>
          <button id="pay-button" type="submit" class="btn btn-primary btn-lg">Pay</button>
        </form>
      </section>

      <aside>
        <div class="card">
          <h2 class="card-title">Your basket</h2>
          <ul id="checkout-summary-items" class="summary-items"></ul>
          <div class="summary-row total">
            <span>Total</span>
            <span id="checkout-total">$0.00</span>
          </div>
        </div>
        <div class="card">
          <h2 class="card-title">Pickup location</h2>
          ${mapBlock}
        </div>
      </aside>
    </div>
    `,
  });
}

function renderConfirmationPage(mode) {
  return renderLayout({
    title: 'Order Confirmed',
    page: 'confirmation',
    mode,
    bodyHtml: `
    <div class="confirm-wrap">
      <div id="confirm-loading" class="loading-box" role="status" aria-busy="true">
        <span class="spinner" aria-hidden="true"></span>
        <span>Loading order confirmation...</span>
      </div>

      <div id="confirm-error" class="banner" role="alert" hidden></div>

      <section id="confirm-card" class="card" hidden>
        <div class="confirm-hero">
          <div class="confirm-check" aria-hidden="true">
            <svg viewBox="0 0 28 28" width="28" height="28">
              <path d="M6 14.5 L11.5 20 L22 9" stroke="#2c7a45" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
            </svg>
          </div>
          <div>
            <h1 class="page-title">Order confirmed</h1>
            <span id="confirm-order-number" class="order-number-pill">Order #GF-1001</span>
          </div>
        </div>

        <div id="confirm-email-banner" class="banner" role="status" hidden></div>

        <div class="detail-grid">
          <div>
            <span class="detail-label">Shopper</span>
            <strong id="confirm-name"></strong>
          </div>
          <div>
            <span class="detail-label">Pickup slot</span>
            <strong id="confirm-slot"></strong>
          </div>
          <div>
            <span class="detail-label">Pickup location</span>
            <strong>Greenfork Barn, 412 Cedar Ave (Bay B)</strong>
          </div>
          <div>
            <span class="detail-label">Total paid</span>
            <strong id="confirm-total"></strong>
          </div>
        </div>

        <h2 class="card-title">Items reserved</h2>
        <ul id="confirm-items" class="summary-items"></ul>

        <div class="actions-row">
          <a class="btn btn-primary" href="/">Back to the shop</a>
        </div>
      </section>
    </div>
    `,
  });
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
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

export function createAppServer(options = {}) {
  const mode = options.mode === 'hardened' ? 'hardened' : 'fragile';
  const webhookSecret = options.webhookSecret ?? process.env.PAYLANE_WEBHOOK_SECRET ?? 'whsec_greenfork_demo';
  const orders = new Map();
  // Hardened checkout: one record per idempotency key the browser keeps for its attempt.
  const attempts = new Map();
  const emailQueue = [];
  let nextOrderSeq = 1041;

  const saved = loadSavedCatalogue();
  const catalogCache = {
    products: saved.products,
    cachedTime: saved.savedAt,
  };

  const stylesCss = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');

  async function trySendEmailHardened(payload) {
    try {
      const emailRes = await fetch(`${EMAIL_ORIGIN}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `receipt-${payload.orderNumber}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(1200),
      });
      if (!emailRes.ok) return false;
      const body = await emailRes.json();
      return Boolean(body && typeof body.id === 'string');
    } catch {
      return false;
    }
  }

  function receiptFor(order) {
    return {
      to: order.email,
      subject: `Greenfork Co-op order ${order.orderNumber}`,
      text: `Thanks ${order.customerName}! Your order ${order.orderNumber} is reserved for ${SLOT_LABELS[order.pickupSlot] || order.pickupSlot} at 412 Cedar Ave.`,
      orderNumber: order.orderNumber,
    };
  }

  async function sendReceipt(order) {
    const payload = receiptFor(order);
    if (await trySendEmailHardened(payload)) {
      order.emailStatus = 'sent';
    } else {
      order.emailStatus = 'queued';
      emailQueue.push({ orderNumber: order.orderNumber, payload, attempts: 1 });
    }
  }

  let emailRetryTimer = null;
  if (mode === 'hardened') {
    emailRetryTimer = setInterval(async () => {
      const due = emailQueue.splice(0, emailQueue.length);
      for (const job of due) {
        const sent = await trySendEmailHardened(job.payload);
        if (sent) {
          const order = orders.get(job.orderNumber);
          if (order) order.emailStatus = 'sent';
        } else if (job.attempts < 10) {
          job.attempts += 1;
          emailQueue.push(job);
        }
      }
    }, 30000);
    emailRetryTimer.unref();
  }

  async function handleProducts(res) {
    if (mode === 'hardened') {
      try {
        const upstream = await fetch(`${SUPPLIER_ORIGIN}/v1/products`, {
          signal: AbortSignal.timeout(1500),
        });
        if (!upstream.ok) {
          throw new Error(`supplier_http_${upstream.status}`);
        }
        const data = await upstream.json();
        if (!data || !isValidProductList(data.products)) {
          throw new Error('supplier_invalid_payload');
        }
        catalogCache.products = data.products;
        catalogCache.cachedTime = formatClock(new Date());
        sendJson(res, 200, {
          products: data.products,
          stale: false,
          cachedTime: catalogCache.cachedTime,
        });
      } catch {
        sendJson(res, 200, {
          products: catalogCache.products,
          stale: true,
          cachedTime: catalogCache.cachedTime,
        });
      }
      return;
    }

    try {
      const upstream = await fetch(`${SUPPLIER_ORIGIN}/v1/products`);
      const data = await upstream.json();
      sendJson(res, 200, data);
    } catch (err) {
      const causeCode = err && err.cause && err.cause.code ? ` (${err.cause.code})` : '';
      sendJson(res, 500, { error: `${err.message}${causeCode}` });
    }
  }

  // Called from the charge reply or from Paylane's webhook, whichever comes first.
  function confirmAttempt(attempt, charge) {
    if (attempt.order) return { order: attempt.order, created: false };
    const order = {
      orderNumber: attempt.orderNumber,
      chargeId: charge.id,
      ...attempt.details,
      emailStatus: 'sending',
      createdAt: new Date().toISOString(),
    };
    attempt.order = order;
    attempt.status = 'confirmed';
    orders.set(order.orderNumber, order);
    return { order, created: true };
  }

  function cleanItems(items) {
    if (!Array.isArray(items) || items.length === 0 || items.length > 40) return null;
    const out = [];
    for (const item of items) {
      const qty = Number(item && item.qty);
      const priceCents = Number(item && item.priceCents);
      if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') return null;
      if (!Number.isInteger(qty) || qty < 1 || qty > 50) return null;
      if (!Number.isInteger(priceCents) || priceCents < 1) return null;
      out.push({ id: item.id, name: item.name, farm: String(item.farm || ''), unit: String(item.unit || ''), priceCents, qty });
    }
    return out;
  }

  async function handleHardenedCheckout(req, res, body) {
    const customerName = String(body.customerName || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().slice(0, 120);
    const pickupSlot = SLOT_LABELS[body.pickupSlot] ? body.pickupSlot : 'today-16';
    const items = cleanItems(body.items);

    if (!customerName || !email.includes('@') || !items) {
      sendJson(res, 400, {
        ok: false,
        paymentStatus: 'not_charged',
        message: 'Please enter your name, a valid email, and at least one item. You have not been charged.',
      });
      return;
    }

    const rawKey = body.idempotencyKey || req.headers['idempotency-key'];
    const key =
      typeof rawKey === 'string' && /^[\w-]{8,80}$/.test(rawKey.trim())
        ? rawKey.trim()
        : `gf_srv_${crypto.randomUUID()}`;

    let attempt = attempts.get(key);
    if (attempt && attempt.order) {
      sendJson(res, 200, { ok: true, order: attempt.order });
      return;
    }
    if (!attempt) {
      attempt = { status: 'pending', orderNumber: `GF-${++nextOrderSeq}`, order: null, details: null };
      attempts.set(key, attempt);
    }
    const totalCents = items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);
    attempt.details = { customerName, email, pickupSlot, items, totalCents };
    attempt.status = 'pending';

    const unknownReply = () => {
      if (attempt.order) return sendJson(res, 200, { ok: true, order: attempt.order });
      attempt.status = 'unknown';
      sendJson(res, 502, {
        ok: false,
        paymentStatus: 'unknown',
        message:
          'We did not get an answer from our payments company, so your payment status is unknown. Your cart is saved, and trying again will not charge you twice.',
      });
    };

    let charge;
    try {
      const chargeRes = await fetch(`${PAYMENTS_ORIGIN}/v1/charges`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify({
          amountCents: totalCents,
          currency: 'USD',
          customerName,
          orderRef: attempt.orderNumber,
          metadata: { checkoutKey: key },
          webhookUrl: `http://127.0.0.1:${server.address().port}/api/webhooks/paylane`,
        }),
        signal: AbortSignal.timeout(2500),
      });

      // A clear refusal means nothing was taken. Anything else might have been.
      if (chargeRes.status === 503 || chargeRes.status === 429 || (chargeRes.status >= 400 && chargeRes.status < 500)) {
        await chargeRes.arrayBuffer().catch(() => {});
        if (attempt.order) return sendJson(res, 200, { ok: true, order: attempt.order });
        attempt.status = 'not_charged';
        sendJson(res, 502, {
          ok: false,
          paymentStatus: 'not_charged',
          message:
            'Our payments company is not taking payments right now. Your card was not charged and your cart is saved. Please try again in a minute.',
        });
        return;
      }
      if (!chargeRes.ok) return unknownReply();

      const parsed = await chargeRes.json();
      if (!parsed || typeof parsed.id !== 'string' || parsed.status !== 'succeeded') return unknownReply();
      charge = parsed;
    } catch {
      return unknownReply();
    }

    const { order, created } = confirmAttempt(attempt, charge);
    if (created) await sendReceipt(order);
    sendJson(res, 200, { ok: true, order });
  }

  async function handlePaylaneWebhook(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const given = Buffer.from(String(req.headers['paylane-signature'] || ''), 'utf8');
    const expected = Buffer.from(crypto.createHmac('sha256', webhookSecret).update(raw).digest('hex'), 'utf8');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      sendJson(res, 401, { error: 'bad_signature' });
      return;
    }
    let event;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      sendJson(res, 400, { error: 'invalid_json' });
      return;
    }
    const charge = event && event.data;
    const key = charge && charge.metadata && charge.metadata.checkoutKey;
    const attempt = typeof key === 'string' ? attempts.get(key) : null;
    if (event.type === 'charge.succeeded' && attempt && attempt.details && charge.status === 'succeeded') {
      const { order, created } = confirmAttempt(attempt, charge);
      if (created) sendReceipt(order).catch(() => {});
    }
    sendJson(res, 200, { received: true });
  }

  async function handleCheckout(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { ok: false, message: 'Invalid checkout request.' });
      return;
    }

    if (mode === 'hardened') {
      await handleHardenedCheckout(req, res, body);
      return;
    }

    const customerName = String(body.customerName || '').trim();
    const email = String(body.email || '').trim();
    const pickupSlot = String(body.pickupSlot || 'today-16');
    const items = Array.isArray(body.items) ? body.items : [];

    if (!customerName || !email || items.length === 0) {
      sendJson(res, 400, { ok: false, error: 'Please enter your name, email, and at least one item.' });
      return;
    }

    const totalCents = items.reduce(
      (sum, item) => sum + Number(item.priceCents || 0) * Number(item.qty || 0),
      0
    );

    try {
      const chargeRes = await fetch(`${PAYMENTS_ORIGIN}/v1/charges`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          amountCents: totalCents,
          currency: 'USD',
          customerName,
        }),
      });
      if (!chargeRes.ok) {
        sendJson(res, 502, { ok: false, error: 'Payment failed' });
        return;
      }
      const charge = await chargeRes.json();

      const orderNumber = `GF-${++nextOrderSeq}`;
      const order = {
        orderNumber,
        chargeId: charge.id,
        customerName,
        email,
        pickupSlot,
        items,
        totalCents,
        emailStatus: 'sent',
        createdAt: new Date().toISOString(),
      };
      orders.set(orderNumber, order);

      await fetch(`${EMAIL_ORIGIN}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          to: email,
          subject: `Greenfork Co-op order ${orderNumber}`,
          text: `Thanks ${customerName}! Your order ${orderNumber} is confirmed for ${SLOT_LABELS[pickupSlot] || pickupSlot}.`,
          orderNumber,
        }),
      });

      sendJson(res, 200, { ok: true, order });
    } catch (err) {
      sendJson(res, 502, { ok: false, error: err.message || 'Checkout failed' });
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/') {
      sendHtml(res, 200, renderShopPage(mode));
      return;
    }

    if (method === 'GET' && pathname === '/cart') {
      sendHtml(res, 200, renderCartPage(mode));
      return;
    }

    if (method === 'GET' && pathname === '/checkout') {
      sendHtml(res, 200, renderCheckoutPage(mode));
      return;
    }

    if (method === 'GET' && pathname === '/confirmation') {
      sendHtml(res, 200, renderConfirmationPage(mode));
      return;
    }

    if (method === 'GET' && pathname === '/styles.css') {
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'content-length': Buffer.byteLength(stylesCss),
      });
      res.end(stylesCss);
      return;
    }

    if (method === 'GET' && pathname === '/app.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': Buffer.byteLength(appJs),
      });
      res.end(appJs);
      return;
    }

    if (method === 'GET' && pathname === '/api/products') {
      await handleProducts(res);
      return;
    }

    if (method === 'POST' && pathname === '/api/checkout') {
      await handleCheckout(req, res);
      return;
    }

    if (method === 'POST' && pathname === '/api/webhooks/paylane') {
      await handlePaylaneWebhook(req, res);
      return;
    }

    if (method === 'GET' && pathname === '/api/checkout/status') {
      const attempt = attempts.get(url.searchParams.get('key') || '');
      if (!attempt) {
        sendJson(res, 200, { status: 'none' });
      } else if (attempt.order) {
        sendJson(res, 200, { status: 'confirmed', orderNumber: attempt.order.orderNumber });
      } else {
        sendJson(res, 200, { status: attempt.status });
      }
      return;
    }

    if (method === 'GET' && pathname.startsWith('/api/orders/')) {
      const orderNumber = decodeURIComponent(pathname.slice('/api/orders/'.length));
      const order = orders.get(orderNumber);
      if (!order) {
        sendJson(res, 404, { error: 'Order not found' });
        return;
      }
      sendJson(res, 200, { order });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  server.on('close', () => {
    if (emailRetryTimer) clearInterval(emailRetryTimer);
  });

  return { server, orders, emailQueue };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const mode = process.env.MODE === 'hardened' ? 'hardened' : 'fragile';
  const { server } = createAppServer({ mode });
  server.listen(port, '127.0.0.1', () => {
    console.log(`Greenfork Co-op (${mode}) listening on http://127.0.0.1:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
