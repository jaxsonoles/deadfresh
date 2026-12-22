import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guessRole, ROLES, roleLabel } from '../../src/runner/roles.mjs';

const ALL = ['payments', 'email', 'maps', 'analytics', 'auth', 'orders', 'cdn', 'ai', 'other'];

test('ROLES has a plain label for every role and nothing else', () => {
  assert.deepEqual(Object.keys(ROLES).sort(), [...ALL].sort());
  assert.equal(ROLES.payments, 'payments company');
  assert.equal(ROLES.email, 'email company');
  assert.equal(ROLES.maps, 'map');
  for (const l of Object.values(ROLES)) {
    assert.equal(typeof l, 'string');
    assert.ok(!l.includes('—'));
  }
  assert.ok(Object.isFrozen(ROLES));
});

test('well-known provider domains', () => {
  const cases = {
    'api.stripe.com': 'payments', 'js.stripe.com': 'payments', 'm.stripe.network': 'payments', 'api-m.paypal.com': 'payments',
    'checkout-test.adyen.com': 'payments', 'connect.squareup.com': 'payments', 'api.razorpay.com': 'payments',
    'api.sendgrid.com': 'email', 'api.postmarkapp.com': 'email', 'api.mailgun.net': 'email', 'api.resend.com': 'email',
    'email.us-east-1.amazonaws.com': 'email', 'email-smtp.eu-west-1.amazonaws.com': 'email',
    'maps.googleapis.com': 'maps', 'api.mapbox.com': 'maps', 'tile.openstreetmap.org': 'maps', 'a.tile.openstreetmap.org': 'maps',
    'www.google-analytics.com': 'analytics', 'www.googletagmanager.com': 'analytics', 'o450.ingest.sentry.io': 'analytics',
    'us.i.posthog.com': 'analytics', 'api-js.mixpanel.com': 'analytics', 'cdn.segment.com': 'analytics', 'plausible.io': 'analytics',
    'dev-abc.us.auth0.com': 'auth', 'api.clerk.com': 'auth', 'login.microsoftonline.com': 'auth',
    'cognito-idp.us-east-1.amazonaws.com': 'auth', 'identitytoolkit.googleapis.com': 'auth',
    'xyzcompany.supabase.co': 'orders', 'firestore.googleapis.com': 'orders', 'shop.myshopify.com': 'orders',
    'cdn.jsdelivr.net': 'cdn', 'fonts.googleapis.com': 'cdn', 'fonts.gstatic.com': 'cdn', 'res.cloudinary.com': 'cdn',
    'd1234.cloudfront.net': 'cdn', 'mybucket.s3.amazonaws.com': 'cdn',
    'api.openai.com': 'ai', 'api.anthropic.com': 'ai', 'generativelanguage.googleapis.com': 'ai', 'api.mistral.ai': 'ai',
    'bedrock-runtime.us-east-1.amazonaws.com': 'ai',
  };
  for (const [host, role] of Object.entries(cases)) assert.equal(guessRole(host), role, host);
});

test('longest suffix wins over a shorter one', () => {
  assert.equal(guessRole('maps.googleapis.com'), 'maps');
  assert.equal(guessRole('fonts.googleapis.com'), 'cdn');
  assert.equal(guessRole('oauth2.googleapis.com'), 'auth');
  assert.equal(guessRole('track.customer.io'), 'analytics');
  assert.equal(guessRole('api.customer.io'), 'email');
});

test('keyword fallback for unknown hosts (the demo hosts)', () => {
  assert.equal(guessRole('api.paylane.test'), 'payments');
  assert.equal(guessRole('tiles.mapnest.test'), 'maps');
  assert.equal(guessRole('cdn.statpixel.test'), 'analytics');
  assert.equal(guessRole('api.harvestlink.test'), 'other');
  assert.equal(guessRole('billing.example.com'), 'payments');
  assert.equal(guessRole('mail.example.com'), 'email');
  assert.equal(guessRole('auth.example.com'), 'auth');
  assert.equal(guessRole('orders.example.com'), 'orders');
  assert.equal(guessRole('static.example.com'), 'cdn');
  assert.equal(guessRole('images.example.com'), 'cdn');
  assert.equal(guessRole('llm.internal.example'), 'ai');
});

test('keywords do not fire inside unrelated words', () => {
  assert.equal(guessRole('blog.example.com'), 'other', 'blog is not logs');
  assert.equal(guessRole('static.example.com'), 'cdn', 'static is not stats');
  assert.equal(guessRole('display.example.com'), 'other', 'display does not contain pay');
  assert.equal(guessRole('acme.ai'), 'other', 'a .ai TLD alone is not an AI service');
  assert.equal(guessRole('example.com'), 'other');
});

test('host normalisation: case, port, trailing dot, wildcard, scheme', () => {
  assert.equal(guessRole('API.Stripe.COM'), 'payments');
  assert.equal(guessRole('api.stripe.com:443'), 'payments');
  assert.equal(guessRole('api.stripe.com.'), 'payments');
  assert.equal(guessRole('*.ingest.sentry.io'), 'analytics');
  assert.equal(guessRole('https://api.sendgrid.com/v3/mail/send'), 'email');
  assert.equal(guessRole('fooclarity.ms'), 'other', 'suffix match needs a dot boundary');
  assert.equal(guessRole('www.clarity.ms'), 'analytics');
});

test('empty and odd input gives other, never throws', () => {
  for (const h of ['', null, undefined, 42, '[::1]:8080', 'localhost', '127.0.0.1']) assert.equal(guessRole(h), 'other', String(h));
});

test('every guess is a known role', () => {
  for (const h of ['a.b', 'x.y.z.test', 'pay.me', 'stats.foo.io', 'id.foo.dev', 'store.foo.dev', 'files.foo.dev']) assert.ok(ALL.includes(guessRole(h)), h);
});

test('roleLabel falls back to the label for other', () => {
  assert.equal(roleLabel('payments'), 'payments company');
  assert.equal(roleLabel('nope'), ROLES.other);
});
