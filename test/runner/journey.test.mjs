import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { addSkipped, readKeep, runJourney, withCeiling } from '../../src/runner/journey.mjs';

const PAGE = `<!doctype html><title>Shop</title>
<p>Cart: <span data-testid="cart">0</span></p>
<button id="add" onclick="document.querySelector('[data-testid=cart]').textContent = String(Number(document.querySelector('[data-testid=cart]').textContent) + 1)">Add</button>
<button id="pay">Pay</button>
<div id="out"></div>
<script>
  let presses = 0;
  document.getElementById('pay').onclick = () => { presses++; if (presses >= 2) document.getElementById('out').textContent = 'Order confirmed'; };
</script>`;

let server; let baseUrl; let browser;
before(async () => {
  server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); server?.close(); });

async function setup(patience = 1500) {
  const context = await browser.newContext({ baseURL: baseUrl });
  context.setDefaultTimeout(patience);
  context.setDefaultNavigationTimeout(patience);
  const page = await context.newPage();
  const t0 = Date.now();
  const events = [];
  const now = () => Date.now() - t0;
  const emit = (type, text) => events.push({ t: now(), type, text });
  return { context, page, events, now, emit, patience };
}

test('retry: an impatient user presses again once, step is ok-on-retry', async () => {
  const s = await setup();
  const started = [];
  const res = await runJourney({
    journey: {
      name: 'Checkout',
      async run({ page, step }) {
        await step('Open the shop', async () => { await page.goto('/'); await page.getByText('Cart').waitFor(); });
        await step('Pay', async () => { await page.getByRole('button', { name: 'Pay' }).click(); await page.getByText('Order confirmed').waitFor({ timeout: 400 }); }, { retry: true });
      },
    },
    page: s.page, baseUrl, patience: s.patience, now: s.now, emit: s.emit, onStepStart: (n) => started.push(n),
  });
  await s.context.close();
  assert.equal(res.completed, true);
  assert.deepEqual(res.steps.map((x) => [x.name, x.status, x.attempts]), [['Open the shop', 'ok', 1], ['Pay', 'ok-on-retry', 2]]);
  assert.deepEqual(s.events.map((e) => e.type), ['step', 'step', 'retry']);
  assert.match(s.events[2].text, /Pay/);
  assert.deepEqual(started, ['Open the shop', 'Pay']);
  assert.ok(res.steps[1].startedAt >= res.steps[0].endedAt);
});

test('final failure: remaining steps are skipped and never run', async () => {
  const s = await setup(800);
  let ranLater = false;
  const res = await runJourney({
    journey: {
      name: 'Checkout',
      async run({ page, step }) {
        await step('Open', async () => { await page.goto('/'); });
        await step('Find nothing', async () => { await page.getByText('Not on this page').waitFor(); });
        await step('Later', async () => { ranLater = true; });
        ranLater = true;
      },
    },
    page: s.page, baseUrl, patience: s.patience, now: s.now, emit: s.emit,
  });
  await s.context.close();
  assert.equal(res.completed, false);
  assert.equal(ranLater, false);
  assert.equal(res.failedStep, 'Find nothing');
  assert.equal(res.steps[1].status, 'failed');
  assert.match(res.steps[1].error, /Timeout|timeout/);
  assert.ok(!/Call log/.test(res.steps[1].error));
  assert.deepEqual(s.events.map((e) => e.type), ['step', 'step', 'step-failed']);
  // the later step is filled in from the baseline
  addSkipped(res.steps, [{ name: 'Open' }, { name: 'Find nothing' }, { name: 'Later' }]);
  assert.deepEqual(res.steps.map((x) => x.status), ['ok', 'failed', 'skipped']);
});

test('journey code that swallows the stop still cannot run more steps', async () => {
  const s = await setup(500);
  let ran = false;
  const res = await runJourney({
    journey: {
      name: 'J',
      async run({ step }) {
        try { await step('Boom', async () => { throw new Error('nope'); }); } catch {}
        try { await step('After', async () => { ran = true; }); } catch {}
      },
    },
    page: s.page, baseUrl, patience: s.patience, now: s.now, emit: s.emit,
  });
  await s.context.close();
  assert.equal(ran, false);
  assert.equal(res.completed, false);
  assert.deepEqual(res.steps.map((x) => x.status), ['failed', 'skipped']);
});

test('patience is a hard ceiling on a step, and the page default timeout', async () => {
  const s = await setup(700);
  let t = Date.now();
  const res = await runJourney({
    journey: { name: 'J', async run({ step }) { await step('Wait forever', () => new Promise(() => {})); } },
    page: s.page, baseUrl, patience: s.patience, now: s.now, emit: s.emit,
  });
  const took = Date.now() - t;
  assert.ok(took >= 650 && took < 2000, `took ${took}`);
  assert.match(res.steps[0].error, /patience/);

  await s.page.goto('/');
  t = Date.now();
  await assert.rejects(s.page.getByText('Missing').waitFor());
  assert.ok(Date.now() - t < 1500, 'page default timeout is patience');
  await s.context.close();
});

test('retry gets its own patience; total failure after two attempts', async () => {
  const s = await setup(400);
  let attempts = 0;
  const t = Date.now();
  const res = await runJourney({
    journey: { name: 'J', async run({ step }) { await step('Pay', () => { attempts++; return new Promise(() => {}); }, { retry: true }); } },
    page: s.page, baseUrl, patience: s.patience, now: s.now, emit: s.emit,
  });
  await s.context.close();
  assert.equal(attempts, 2);
  assert.ok(Date.now() - t >= 780);
  assert.equal(res.steps[0].status, 'failed');
  assert.equal(res.steps[0].attempts, 2);
  assert.deepEqual(s.events.map((e) => e.type), ['step', 'retry', 'step-failed']);
});

test('keep: read after each successful step, never hangs or throws, frozen after a failure', async () => {
  const s = await setup(800);
  const res = await runJourney({
    journey: {
      name: 'J',
      async run({ page, step, keep }) {
        await step('Open', async () => { await page.goto('/'); });
        keep('cart', async () => page.getByTestId('cart').innerText());
        keep('hangs', () => new Promise(() => {}));
        keep('throws', () => { throw new Error('bad'); });
        keep('slow-locator', async () => page.getByTestId('nope').innerText());
        await step('Add two', async () => { await page.locator('#add').click(); await page.locator('#add').click(); });
        await step('Break', async () => { await page.locator('#add').click(); throw new Error('stop here'); });
      },
    },
    page: s.page, baseUrl, patience: s.patience, now: s.now, emit: s.emit,
  });
  assert.equal(res.kept.cart, '2', 'value from the last successful step, not after the failing one');
  assert.equal('hangs' in res.kept, false);
  assert.equal('throws' in res.kept, false);
  assert.deepEqual([...res.keeps.keys()], ['cart', 'hangs', 'throws', 'slow-locator']);
  // a capped read
  const t = Date.now();
  const r = await readKeep(res.keeps.get('hangs'), { page: s.page });
  assert.ok(Date.now() - t < 1300);
  assert.equal(r.ok, false);
  const r2 = await readKeep(res.keeps.get('cart'), { page: s.page });
  assert.deepEqual(r2, { ok: true, value: '3' });
  await s.context.close();
});

test('withCeiling does not leak an unhandled rejection from the loser', async () => {
  let unhandled = 0;
  const on = () => { unhandled++; };
  process.on('unhandledRejection', on);
  await assert.rejects(withCeiling(() => new Promise((_, rej) => setTimeout(() => rej(new Error('late')), 50)), 10, () => new Error('ceiling')), /ceiling/);
  await new Promise((r) => setTimeout(r, 100));
  process.off('unhandledRejection', on);
  assert.equal(unhandled, 0);
});

test('an error in journey code outside a step fails the journey', async () => {
  const s = await setup(500);
  const res = await runJourney({
    journey: { name: 'J', async run({ step }) { await step('A', async () => {}); throw new Error('oops'); } },
    page: s.page, baseUrl, patience: s.patience, now: s.now, emit: s.emit,
  });
  await s.context.close();
  assert.equal(res.completed, false);
  assert.match(res.error, /oops/);
});
