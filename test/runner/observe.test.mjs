import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { STILL_LOADING, isPainted, observePage, trackPainted } from '../../src/runner/observe.mjs';
import { CURSOR_SCRIPT, installCursor } from '../../src/runner/cursor.mjs';

const BUSY_PAGE = `<!doctype html><title>Busy</title>
<style>.box{width:20px;height:20px;display:inline-block}</style>
<h1>Checkout</h1>
<p>We are loading new products every week, so please come back and see what is fresh.</p>
<div class="box spinner-border"></div>
<div class="box" aria-busy="true" aria-label="Saving cart"></div>
<p><span>Placing order…</span></p>
<div role="alert">Your card was declined.</div>
<button>Pay</button> <a href="/x">Home</a> <input name="q">
<!-- none of these may count as busy -->
<div class="box" style="display:none" aria-busy="true" aria-label="hidden busy"></div>
<div style="opacity:0"><div class="box" role="progressbar" aria-label="transparent bar"></div></div>
<div style="opacity:0.05"><div class="box loader" aria-label="faint loader"></div></div>
<div class="box skeleton" style="position:absolute;top:3000px" aria-label="offscreen skeleton"></div>
<div class="loading" aria-label="zero size"></div>
<div class="box throbber" style="visibility:hidden" aria-label="invisible throbber"></div>
<p style="display:none">Loading hidden text</p>
<p style="position:absolute;left:-5000px">Please wait offscreen</p>
<button style="display:none">Hidden button</button>
<p style="opacity:0">secret transparent words</p>
<div class="box loaded"></div>`;

const APP_PAGE = `<!doctype html><title>App</title><body><div id="root"><button id="b">Go</button></div>
<script>
  window.bodyKids = () => document.body.children.length;
  document.getElementById('b').onclick = () => { document.body.innerHTML = '<div id="root"><p>Rendered again</p></div>'; };
</script></body>`;

let server; let baseUrl; let browser;
before(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/busy') return res.end(BUSY_PAGE);
    if (req.url === '/app') return res.end(APP_PAGE);
    if (req.url === '/stuck') { res.write('<!doctype html><title>Stuck</title><p>Loading…</p><p>Please hold on.</p>'); return; } // never ends
    if (req.url === '/hang' || req.url === '/hang.js') return; // never answers
    if (req.url === '/blocked') return res.end('<!doctype html><html><head><title>Blocked</title><script src="/hang.js"></script></head><body><p>Checkout form</p></body></html>');
    if (req.url === '/cart') return res.end('<!doctype html><title>Cart</title><p>Cart 2</p><a href="/blocked">Proceed to checkout</a>');
    res.end('<!doctype html><title>Plain</title><p>Hello there</p>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); server?.closeAllConnections?.(); server?.close(); });

async function newPage({ cursor = false } = {}) {
  const context = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1000, height: 700 } });
  if (cursor) await installCursor(context);
  context.setDefaultTimeout(3000);
  return { context, page: await context.newPage() };
}

test('busy indicators need real visibility; text, controls and messages', async () => {
  const { context, page } = await newPage();
  await page.goto('/busy');
  const t0 = Date.now();
  const st = await observePage(page, { now: () => Date.now() - t0 });
  await context.close();
  assert.ok(st.busy.includes('spinner'), `spinner in ${JSON.stringify(st.busy)}`);
  assert.ok(st.busy.includes('Saving cart'));
  assert.ok(st.busy.includes('Placing order…'));
  for (const bad of ['hidden busy', 'transparent bar', 'faint loader', 'offscreen skeleton', 'zero size', 'invisible throbber', 'Loading hidden text', 'Please wait offscreen', 'loading', 'loader', 'skeleton', 'throbber']) {
    assert.ok(!st.busy.includes(bad), `"${bad}" must not count: ${JSON.stringify(st.busy)}`);
  }
  assert.equal(st.busy.length, 3, JSON.stringify(st.busy));
  assert.deepEqual(st.messages, ['Your card was declined.']);
  assert.equal(st.title, 'Busy');
  assert.match(st.url, /\/busy$/);
  assert.match(st.text, /Checkout We are loading new products/);
  assert.ok(!st.text.includes('Loading hidden text'));
  assert.ok(!st.text.includes('secret transparent words'));
  assert.ok(!st.text.includes('Hidden button'));
  assert.equal(st.controls, 3, 'button, link, input; hidden button not counted');
  assert.ok(st.t >= 700);
});

test('a spinner that only flashes does not count', async () => {
  const { context, page } = await newPage();
  await page.goto('/plain');
  await page.evaluate(() => {
    const s = document.createElement('div');
    s.className = 'spinner'; s.style.cssText = 'width:30px;height:30px';
    document.body.appendChild(s);
    setTimeout(() => s.remove(), 250);
  });
  const st = await observePage(page);
  assert.deepEqual(st.busy, []);
  // and one that stays does
  await page.evaluate(() => { const s = document.createElement('div'); s.className = 'spinner'; s.style.cssText = 'width:30px;height:30px'; document.body.appendChild(s); });
  assert.deepEqual((await observePage(page)).busy, ['spinner']);
  await context.close();
});

test('observing works, capped, on a page stuck loading', async () => {
  const { context, page } = await newPage();
  page.goto('/stuck', { timeout: 20000 }).catch(() => {});
  await page.waitForURL(/stuck/, { waitUntil: 'commit' });
  await page.getByText('Please hold on.').waitFor();
  let t = Date.now();
  const st = await observePage(page);
  assert.ok(Date.now() - t < 6000, `took ${Date.now() - t}`);
  assert.deepEqual(st.busy, ['Loading…']);
  assert.match(st.text, /Please hold on/);

  // a navigation that never answers: still returns, with the page as it stands
  await page.goto('/plain', { waitUntil: 'commit' }).catch(() => {});
  page.goto('/hang', { timeout: 20000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
  t = Date.now();
  const st2 = await observePage(page);
  assert.ok(Date.now() - t < 6000, `took ${Date.now() - t}`);
  assert.equal(typeof st2.text, 'string');
  await context.close();
});

test('observe never throws on a closed page', async () => {
  const { context, page } = await newPage();
  await page.goto('/plain');
  await context.close();
  const st = await observePage(page, { gapMs: 10 });
  assert.deepEqual(st.busy, []);
  assert.equal(st.text, '');
});

test('cursor: drawn, ripple on click, invisible to observe and to the app, survives re-render and navigation', async () => {
  const { context, page } = await newPage({ cursor: true });
  await page.goto('/app');
  const before = await observePage(page, { gapMs: 10 });
  await page.mouse.move(100, 100);
  const hostInfo = () => page.evaluate(() => {
    const h = document.querySelector('[data-deadfresh-cursor]');
    if (!h) return null;
    const cs = getComputedStyle(h);
    return { parent: h.parentElement?.tagName, open: h.shadowRoot !== null, pe: cs.pointerEvents, hidden: h.getAttribute('aria-hidden'), z: cs.zIndex };
  });
  assert.deepEqual(await hostInfo(), { parent: 'HTML', open: false, pe: 'none', hidden: 'true', z: '2147483647' });
  assert.equal(await page.evaluate(() => window.bodyKids()), 2, 'body children untouched (root + script)');
  // clicks still reach the app (pointer-events none), and the app re-renders its body
  await page.locator('#b').click();
  await page.getByText('Rendered again').waitFor();
  assert.ok(await hostInfo(), 'still mounted after re-render');
  // the app nukes <html> children entirely
  await page.evaluate(() => { document.documentElement.replaceChildren(document.createElement('head'), document.createElement('body')); document.body.textContent = 'fresh'; });
  await page.waitForFunction(() => !!document.querySelector('[data-deadfresh-cursor]'), null, { timeout: 2000 });
  const after = await observePage(page, { gapMs: 10 });
  assert.equal(after.text, 'fresh');
  assert.equal(after.controls, 0);
  assert.equal(before.controls, 1);
  // survives navigation
  await page.goto('/plain');
  await page.mouse.move(200, 200);
  await page.mouse.down(); await page.mouse.up();
  assert.ok(await hostInfo());
  const st = await observePage(page, { gapMs: 10 });
  assert.equal(st.text, 'Hello there');
  assert.deepEqual(st.busy, []);
  await context.close();
});

test('cursor script never throws, even without a document body or in a frame', async () => {
  const { context, page } = await newPage();
  await page.goto('/plain');
  const errors = [];
  page.on('pageerror', (e) => errors.push(e));
  await page.evaluate((src) => { const f = new Function(src); f(); f(); }, CURSOR_SCRIPT);
  await page.setContent('<iframe srcdoc="<p>in frame</p>"></iframe>');
  await page.evaluate((src) => { document.querySelector('iframe').contentWindow.eval(src); }, CURSOR_SCRIPT);
  assert.deepEqual(errors, []);
  await context.close();
});

test('a navigation that commits but never paints is observed as the frozen previous page, still loading', async () => {
  const context = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1000, height: 700 } });
  const tracker = await trackPainted(context);
  const page = await context.newPage();
  await page.goto('/cart');
  page.getByText('Proceed to checkout').click().catch(() => {});
  await page.waitForURL(/blocked/, { waitUntil: 'commit' });
  assert.equal(await isPainted(page), false);
  const st = await observePage(page, { lastPainted: tracker.last });
  assert.match(st.url, /\/blocked$/);
  assert.match(st.text, /Cart 2 Proceed to checkout/);
  assert.equal(st.controls, 1);
  assert.deepEqual(st.busy, [STILL_LOADING]);
  await context.close();

  // nothing painted before: an empty screen, still loading
  const second = await newPage();
  second.page.goto('/blocked').catch(() => {});
  await second.page.waitForURL(/blocked/, { waitUntil: 'commit' });
  const st2 = await observePage(second.page, { lastPainted: () => null });
  assert.equal(st2.text, '');
  assert.deepEqual(st2.busy, [STILL_LOADING]);
  assert.equal(await isPainted(second.page), false);
  await second.page.goto('/plain');
  assert.equal(await isPainted(second.page), true);
  await second.context.close();
});
