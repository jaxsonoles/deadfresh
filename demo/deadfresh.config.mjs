// Greenfork Co-op, as first shipped (MODE=fragile). Run from the repo root:
//   node bin/deadfresh.mjs run --config demo/deadfresh.config.mjs
// Paths are relative to this folder.

const PROVIDERS_PORT = 4010;

export const checkoutJourney = {
  name: 'Checkout',
  async run({ page, step, keep }) {
    await step('Open the shop', async () => {
      await page.goto('/');
      await page.getByText('Heirloom Carrots').waitFor();
    });

    await step('Fill the cart', async () => {
      await page.getByTestId('add-carrots').click();
      await page.getByTestId('add-sourdough').click();
      await page.getByTestId('cart-count').filter({ hasText: '2' }).waitFor();
    });

    keep('cart', async () => page.getByTestId('cart-count').innerText());

    await step('Go to checkout', async () => {
      await page.getByTestId('nav-cart').click();
      await page.getByRole('link', { name: 'Proceed to checkout' }).click();
      await page.getByLabel('Your name').fill('Maya Lin');
      await page.getByLabel('Email for receipt').fill('maya@example.com');
      await page.getByLabel('Pickup slot').selectOption('today-16');
    });

    await step(
      'Pay',
      async () => {
        await page.getByRole('button', { name: /^Pay \$/ }).click();
        await page.getByText('Order confirmed').waitFor();
      },
      { retry: true }
    );
  },
};

export function greenforkConfig({ name, mode, providersPort }) {
  const providersUrl = `http://127.0.0.1:${providersPort}`;
  return {
    name,
    start: 'node app/server.mjs',
    url: 'http://127.0.0.1:{port}',
    ready: '/',
    cwd: '.',
    env: { MODE: mode },
    standIns: {
      start: `PROVIDERS_PORT=${providersPort} node providers.mjs`,
      ready: `${providersUrl}/healthz`,
    },
    upstreams: {
      'api.harvestlink.test': providersUrl,
      'api.paylane.test': providersUrl,
      'api.postbird.test': providersUrl,
      'tiles.mapnest.test': providersUrl,
      'cdn.statpixel.test': providersUrl,
    },
    hosts: {
      roles: {
        'api.harvestlink.test': 'other',
        'api.paylane.test': 'payments',
        'api.postbird.test': 'email',
        'tiles.mapnest.test': 'maps',
        'cdn.statpixel.test': 'analytics',
      },
    },
    workers: 3,
    patience: 6000,
    viewport: { width: 1280, height: 720 },
    journeys: [checkoutJourney],
  };
}

export default greenforkConfig({ name: 'Greenfork Co-op', mode: 'fragile', providersPort: PROVIDERS_PORT });
