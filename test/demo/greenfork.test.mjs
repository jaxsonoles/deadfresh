import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadConfig } from '../../src/config.mjs';
import {
  ROOT,
  SERVER_HOSTS,
  BROWSER_HOSTS,
  RAW_ERROR,
  startCase,
  runJourney,
  visibleText,
  visibleSpinners,
} from './helpers/harness.mjs';

const FRAGILE_CONFIG = path.join(ROOT, 'demo/deadfresh.config.mjs');
const HARDENED_CONFIG = path.join(ROOT, 'demo/deadfresh.hardened.config.mjs');

const fragile = await loadConfig(FRAGILE_CONFIG);
const hardened = await loadConfig(HARDENED_CONFIG);
const journey = fragile.journeys[0];

let browser;
test.before(async () => {
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
});

/** Run `fn` over `items`, at most `limit` at a time. */
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    })
  );
  return results;
}

/** The journey's steps before Pay, so a test can press Pay itself. */
async function upToPay(page) {
  page.setDefaultTimeout(6000);
  await journey.run({
    page,
    keep() {},
    async step(name, fn) {
      if (name !== 'Pay') await fn();
    },
  });
}

async function cartCount(page) {
  return (await page.getByTestId('cart-count').innerText({ timeout: 3000 }).catch(() => '')).trim();
}

test('both configs validate, share the Checkout journey and use their own stand-in port', () => {
  for (const config of [fragile, hardened]) {
    assert.deepEqual(config.warnings, []);
    assert.equal(config.start, 'node app/server.mjs');
    assert.equal(config.cwd, path.join(ROOT, 'demo'));
    assert.equal(config.workers, 3);
    assert.equal(config.patience, 6000);
    assert.equal(config.journeys.length, 1);
    assert.equal(config.journeys[0].name, 'Checkout');
    assert.match(config.standIns.start, /node providers\.mjs$/);
    assert.deepEqual(Object.keys(config.upstreams).sort(), [...SERVER_HOSTS, ...BROWSER_HOSTS].sort());
    assert.equal(config.hosts.roles['api.paylane.test'], 'payments');
    assert.equal(config.hosts.roles['api.postbird.test'], 'email');
    assert.equal(config.hosts.roles['tiles.mapnest.test'], 'maps');
    assert.equal(config.hosts.roles['cdn.statpixel.test'], 'analytics');
  }
  assert.equal(fragile.env.MODE, 'fragile');
  assert.equal(hardened.env.MODE, 'hardened');
  assert.match(fragile.standIns.start, /^PROVIDERS_PORT=4010 /);
  assert.match(hardened.standIns.start, /^PROVIDERS_PORT=4011 /);
  assert.notEqual(fragile.standIns.ready, hardened.standIns.ready);
  for (const host of Object.keys(fragile.upstreams)) {
    assert.equal(fragile.upstreams[host], 'http://127.0.0.1:4010');
    assert.equal(hardened.upstreams[host], 'http://127.0.0.1:4011');
  }
});

for (const mode of ['fragile', 'hardened']) {
  test(`${mode}: the config's Checkout journey completes on a good day`, { timeout: 60000 }, async () => {
    const c = await startCase(browser, { mode });
    try {
      const run = await runJourney(c.page, journey);
      assert.deepEqual(
        run.steps.map((s) => [s.name, s.status, s.retry]),
        [
          ['Open the shop', 'ok', false],
          ['Fill the cart', 'ok', false],
          ['Go to checkout', 'ok', false],
          ['Pay', 'ok', true],
        ]
      );
      assert.ok(run.completed);
      assert.ok(run.keepers.cart, 'journey keeps the cart');

      await c.page.getByText(/Order #GF-\d+/).waitFor();
      await c.page.getByText('A copy of your receipt has been sent to maya@example.com.').waitFor();
      assert.equal(await cartCount(c.page), '0');
      const text = await visibleText(c.page);
      assert.doesNotMatch(text, RAW_ERROR);
      assert.match(text, /Total paid \$11\.30/i);

      assert.equal(c.providers.state.charges.length, 1);
      assert.equal(c.providers.state.charges[0].amountCents, 1130);
      assert.equal(c.providers.state.messages.length, 1);
      assert.ok(c.providers.state.events.some((e) => e.event === 'page_view'), 'analytics pixel ran');
      const hosts = new Set(c.providers.seen.map((r) => r.host));
      for (const h of SERVER_HOSTS) assert.ok(hosts.has(h), `server talked to ${h}`);
    } finally {
      await c.close();
    }
  });
}

test('hardened: the map draws asynchronously and the address is plain text', { timeout: 30000 }, async () => {
  const c = await startCase(browser, { mode: 'hardened' });
  try {
    for (const pagePath of ['/', '/cart', '/checkout', '/confirmation']) {
      const html = await (await fetch(c.app.baseUrl + pagePath)).text();
      assert.doesNotMatch(html, /<script[^>]+https:/, `no third-party script tag served on ${pagePath}`);
    }
    await c.page.goto('/');
    await c.page.getByTestId('add-carrots').click();
    await c.page.goto('/checkout');
    await c.page.locator('#pickup-map svg').waitFor();
    await c.page.getByText('412 Cedar Ave, Northside').waitFor();
  } finally {
    await c.close();
  }
});

// Every host, every fault DeadFresh throws by default. Hardened must never hurt the customer.
const HARDENED_CASES = [];
for (const host of [...SERVER_HOSTS, ...BROWSER_HOSTS]) {
  for (const fault of ['down', 'hang', 'error', 'garbage', 'ghost']) HARDENED_CASES.push({ host, fault });
}

test('hardened: comes through every host x fault without hurting the customer', { timeout: 300000 }, async (t) => {
  const problems = [];
  await pool(HARDENED_CASES, 5, async ({ host, fault }) => {
    const id = `${host}/${fault}`;
    const c = await startCase(browser, { mode: 'hardened', host, fault });
    try {
      const run = await runJourney(c.page, journey);
      const failed = run.steps.find((s) => s.status === 'failed');
      const text = await visibleText(c.page);
      const { charges, messages } = c.providers.state;

      if (RAW_ERROR.test(text)) problems.push(`${id}: raw error on screen: ${text.match(RAW_ERROR)[0]}`);
      if (await visibleSpinners(c.page)) problems.push(`${id}: spinner still showing at the end`);
      if (charges.length > 1) problems.push(`${id}: charged ${charges.length} times`);
      if (messages.length > 1) problems.push(`${id}: ${messages.length} receipts sent`);
      if (c.app.exited) problems.push(`${id}: app exited`);

      t.diagnostic(`${id}: ${run.completed ? 'completed' : `stopped at ${failed?.name}`}, ${charges.length} charge(s)`);
      if (run.completed) {
        if (charges.length !== 1) problems.push(`${id}: completed with ${charges.length} charges`);
        if (host === 'api.postbird.test' && !/receipt may arrive late|Receipt sent/i.test(text)) {
          problems.push(`${id}: confirmation says nothing about the receipt`);
        }
      } else {
        // Only a payments outage may stop the order, and then politely.
        if (host !== 'api.paylane.test' || failed?.name !== 'Pay') {
          problems.push(`${id}: journey failed at "${failed?.name}": ${failed?.error}`);
        } else {
          if (fault === 'ghost') problems.push(`${id}: a lost reply should still end in a confirmed order`);
          if (!/payment status is unknown|card was not charged/i.test(text)) problems.push(`${id}: no plain message`);
          if (charges.length > 0) problems.push(`${id}: charged but no order`);
          await c.page.reload();
          await c.page.getByLabel('Your name').waitFor({ timeout: 3000 }).catch(() => {});
          if ((await cartCount(c.page)) !== '2') problems.push(`${id}: cart lost after reload`);
          if ((await c.page.getByLabel('Your name').inputValue().catch(() => '')) !== 'Maya Lin') {
            problems.push(`${id}: form details lost after reload`);
          }
        }
      }
    } catch (err) {
      problems.push(`${id}: test error ${err.message.split('\n')[0]}`);
    } finally {
      await c.close();
    }
  });
  assert.deepEqual(problems, []);
});

test('hardened: starts on the saved catalogue when the supplier is dead from the first request', { timeout: 60000 }, async () => {
  for (const fault of ['down', 'hang', 'error', 'garbage', 'ghost']) {
    const c = await startCase(browser, { mode: 'hardened', host: 'api.harvestlink.test', fault });
    try {
      await c.page.goto('/');
      await c.page.getByText('Heirloom Carrots').waitFor({ timeout: 4000 });
      await c.page.getByText(/Showing prices from 10:42/).waitFor({ timeout: 1000 });
      assert.equal(await visibleSpinners(c.page), 0, fault);
    } finally {
      await c.close();
    }
  }
});

test('hardened: unknown payment survives a reload and a later retry charges once', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'hardened', host: 'api.paylane.test', fault: 'down' });
  try {
    const run = await runJourney(c.page, journey);
    assert.equal(run.completed, false);
    await c.page.getByText(/payment status is unknown/i).waitFor();
    await c.page.getByText(/trying again will not charge you twice/i).waitFor();

    const keysBefore = new Set(c.providers.seen.filter((r) => r.host === 'api.paylane.test').map((r) => r.key));
    assert.equal(keysBefore.size, 1, 'both presses used one idempotency key');
    assert.ok([...keysBefore][0], 'charge requests carry an idempotency key');

    await c.page.reload();
    await c.page.getByText(/payment status is unknown/i).waitFor();
    assert.equal(await cartCount(c.page), '2');

    c.heal();
    await c.page.getByRole('button', { name: /^Pay \$/ }).click();
    await c.page.getByText('Order confirmed').waitFor();
    const keysAfter = new Set(c.providers.seen.filter((r) => r.host === 'api.paylane.test').map((r) => r.key));
    assert.deepEqual(keysAfter, keysBefore, 'the key survived the reload');
    assert.equal(c.providers.state.charges.length, 1);
    assert.equal(await cartCount(c.page), '0');
  } finally {
    await c.close();
  }
});

test('hardened: a lost payment reply tells the truth, then confirms once Paylane reports the charge', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'hardened', host: 'api.paylane.test', fault: 'ghost' });
  try {
    await upToPay(c.page);
    await c.page.getByRole('button', { name: /^Pay \$/ }).click();
    await c.page.getByText(/payment status is unknown/i).waitFor();
    assert.equal(await cartCount(c.page), '2', 'cart kept while the outcome is unknown');
    await c.page.getByText('Order confirmed').waitFor({ timeout: 6000 });
    assert.equal(c.providers.state.charges.length, 1);
    assert.equal(c.providers.state.webhooks.length, 1);
    assert.equal(c.providers.state.webhooks[0].status, 200);
    assert.equal(await cartCount(c.page), '0');
  } finally {
    await c.close();
  }
});

test('hardened: the app ignores a webhook with a bad signature', { timeout: 30000 }, async () => {
  const c = await startCase(browser, { mode: 'hardened' });
  try {
    const res = await fetch(`${c.app.baseUrl}/api/webhooks/paylane`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'paylane-signature': 'nope' },
      body: JSON.stringify({ type: 'charge.succeeded', data: { id: 'ch_x', status: 'succeeded', metadata: { checkoutKey: 'gf_x' } } }),
    });
    assert.equal(res.status, 401);
  } finally {
    await c.close();
  }
});

// Fragile: each of the honest mistakes shows up the way a customer would meet it.

test('fragile: a lost payment reply plus a second press charges twice, and the cart is already gone', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'fragile', host: 'api.paylane.test', fault: 'ghost' });
  try {
    const run = await runJourney(c.page, journey);
    assert.equal(run.completed, false);
    assert.equal(run.steps.at(-1).name, 'Pay');
    assert.equal(run.steps.at(-1).attempts, 2);
    await c.page.getByText('Something went wrong while completing your order. Please try again.').waitFor();
    assert.equal(c.providers.state.charges.length, 2, 'charged twice');
    assert.equal(c.providers.state.chargesByKey.size, 0, 'no idempotency key sent');
    await c.page.reload();
    assert.equal(await cartCount(c.page), '0', 'cart emptied before payment was known');
  } finally {
    await c.close();
  }
});

test('fragile: a dead email company breaks an order that was already paid for', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'fragile', host: 'api.postbird.test', fault: 'down' });
  try {
    const run = await runJourney(c.page, journey);
    assert.equal(run.completed, false);
    await c.page.getByText(/Something went wrong/).waitFor();
    assert.equal(c.providers.state.charges.length, 2, 'paid, told it failed, paid again');
  } finally {
    await c.close();
  }
});

test('fragile: an email 503 still claims the receipt was sent', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'fragile', host: 'api.postbird.test', fault: 'error' });
  try {
    const run = await runJourney(c.page, journey);
    assert.ok(run.completed);
    await c.page.getByText('A copy of your receipt has been sent to maya@example.com.').waitFor();
    assert.equal(c.providers.state.messages.length, 0);
  } finally {
    await c.close();
  }
});

test('fragile: supplier JSON is used unchecked, so nonsense reaches the screen raw', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'fragile', host: 'api.harvestlink.test', fault: 'garbage' });
  try {
    const run = await runJourney(c.page, journey);
    assert.equal(run.steps[0].status, 'failed');
    await c.page.getByText(/Unexpected token/).waitFor();
  } finally {
    await c.close();
  }
});

test('fragile: no timeout on payments leaves the spinner turning past patience', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'fragile', host: 'api.paylane.test', fault: 'hang' });
  try {
    const run = await runJourney(c.page, journey);
    assert.equal(run.completed, false);
    assert.ok((await visibleSpinners(c.page)) > 0, 'still busy');
    await c.page.getByText('Processing payment...').waitFor();
  } finally {
    await c.close();
  }
});

test('fragile: a hanging analytics script in <head> keeps the shop from rendering', { timeout: 60000 }, async () => {
  const c = await startCase(browser, { mode: 'fragile', host: 'cdn.statpixel.test', fault: 'hang' });
  try {
    const run = await runJourney(c.page, journey, { patience: 4000 });
    assert.equal(run.steps[0].status, 'failed');
    assert.equal(await c.page.getByText('Heirloom Carrots').count(), 0);
  } finally {
    await c.close();
  }
});
