// Guess what an outside host does for the app, from well-known domains and host keywords.
// Pure, no dependencies. The role decides how bad a failure is (a double charge is worse
// than a double analytics ping) and how DeadFresh talks about the host.

/** @typedef {'payments'|'email'|'maps'|'analytics'|'auth'|'orders'|'cdn'|'ai'|'other'} Role */

/** A plain label per role, used in sentences like "the payments company stops answering". */
export const ROLES = Object.freeze({
  payments: 'payments company',
  email: 'email company',
  maps: 'map',
  analytics: 'analytics service',
  auth: 'sign-in service',
  orders: 'order system',
  cdn: 'file host',
  ai: 'AI service',
  other: 'outside service',
});

// Registrable domains (or longer suffixes) of well-known providers. Longest match wins,
// so 'maps.googleapis.com' beats 'googleapis.com'.
const DOMAINS = [
  // payments
  ['stripe.com', 'payments'], ['stripe.network', 'payments'], ['paypal.com', 'payments'], ['paypalobjects.com', 'payments'],
  ['braintreegateway.com', 'payments'], ['braintree-api.com', 'payments'], ['adyen.com', 'payments'], ['adyenpayments.com', 'payments'],
  ['squareup.com', 'payments'], ['squareupsandbox.com', 'payments'], ['klarna.com', 'payments'], ['paddle.com', 'payments'],
  ['lemonsqueezy.com', 'payments'], ['checkout.com', 'payments'], ['razorpay.com', 'payments'], ['mollie.com', 'payments'],
  ['gocardless.com', 'payments'], ['authorize.net', 'payments'], ['plaid.com', 'payments'], ['chargebee.com', 'payments'],
  ['recurly.com', 'payments'], ['afterpay.com', 'payments'], ['affirm.com', 'payments'], ['mercadopago.com', 'payments'],
  // email
  ['sendgrid.com', 'email'], ['sendgrid.net', 'email'], ['postmarkapp.com', 'email'], ['mailgun.net', 'email'], ['mailgun.org', 'email'],
  ['resend.com', 'email'], ['sparkpostmail.com', 'email'], ['sparkpost.com', 'email'], ['mandrillapp.com', 'email'],
  ['mailchimp.com', 'email'], ['brevo.com', 'email'], ['sendinblue.com', 'email'], ['mailjet.com', 'email'], ['loops.so', 'email'],
  ['mailersend.com', 'email'], ['smtp2go.com', 'email'], ['api.customer.io', 'email'],
  // weather and news: 'openweathermap' is not a map
  ['openweathermap.org', 'other'], ['newsapi.org', 'other'],
  // maps
  ['maps.googleapis.com', 'maps'], ['maps.gstatic.com', 'maps'], ['mapbox.com', 'maps'], ['openstreetmap.org', 'maps'],
  ['tile.openstreetmap.org', 'maps'], ['hereapi.com', 'maps'], ['here.com', 'maps'], ['tomtom.com', 'maps'], ['maptiler.com', 'maps'],
  ['arcgis.com', 'maps'], ['arcgisonline.com', 'maps'], ['stadiamaps.com', 'maps'], ['carto.com', 'maps'],
  // analytics, monitoring, tag managers
  ['google-analytics.com', 'analytics'], ['analytics.google.com', 'analytics'], ['googletagmanager.com', 'analytics'],
  ['segment.io', 'analytics'], ['segment.com', 'analytics'], ['mixpanel.com', 'analytics'], ['posthog.com', 'analytics'],
  ['amplitude.com', 'analytics'], ['sentry.io', 'analytics'], ['datadoghq.com', 'analytics'], ['datadoghq.eu', 'analytics'],
  ['plausible.io', 'analytics'], ['hotjar.com', 'analytics'], ['hotjar.io', 'analytics'], ['fullstory.com', 'analytics'],
  ['heapanalytics.com', 'analytics'], ['heap.io', 'analytics'], ['clarity.ms', 'analytics'], ['doubleclick.net', 'analytics'],
  ['connect.facebook.net', 'analytics'], ['nr-data.net', 'analytics'], ['newrelic.com', 'analytics'], ['bugsnag.com', 'analytics'],
  ['logrocket.com', 'analytics'], ['lr-ingest.io', 'analytics'], ['track.customer.io', 'analytics'], ['usefathom.com', 'analytics'],
  ['honeycomb.io', 'analytics'], ['rollbar.com', 'analytics'], ['statsig.com', 'analytics'], ['vercel-insights.com', 'analytics'],
  // auth
  ['auth0.com', 'auth'], ['clerk.com', 'auth'], ['clerk.accounts.dev', 'auth'], ['okta.com', 'auth'], ['accounts.google.com', 'auth'],
  ['oauth2.googleapis.com', 'auth'], ['login.microsoftonline.com', 'auth'], ['identitytoolkit.googleapis.com', 'auth'],
  ['securetoken.googleapis.com', 'auth'], ['workos.com', 'auth'], ['stytch.com', 'auth'], ['onelogin.com', 'auth'],
  ['kinde.com', 'auth'], ['appleid.apple.com', 'auth'], ['github.com', 'auth'],
  // orders and data stores the app keeps orders in
  ['supabase.co', 'orders'], ['supabase.in', 'orders'], ['firestore.googleapis.com', 'orders'], ['firebaseio.com', 'orders'],
  ['myshopify.com', 'orders'], ['shopify.com', 'orders'], ['commercetools.com', 'orders'], ['bigcommerce.com', 'orders'],
  ['airtable.com', 'orders'], ['fauna.com', 'orders'], ['convex.cloud', 'orders'], ['neon.tech', 'orders'], ['planetscale.com', 'orders'],
  ['woocommerce.com', 'orders'], ['saleor.cloud', 'orders'],
  // files, fonts, script CDNs
  ['cloudfront.net', 'cdn'], ['cdnjs.cloudflare.com', 'cdn'], ['jsdelivr.net', 'cdn'], ['unpkg.com', 'cdn'],
  ['fonts.googleapis.com', 'cdn'], ['fonts.gstatic.com', 'cdn'], ['gstatic.com', 'cdn'], ['cloudinary.com', 'cdn'], ['imgix.net', 'cdn'],
  ['akamaihd.net', 'cdn'], ['akamaized.net', 'cdn'], ['fastly.net', 'cdn'], ['s3.amazonaws.com', 'cdn'], ['r2.dev', 'cdn'],
  ['blob.core.windows.net', 'cdn'], ['storage.googleapis.com', 'cdn'], ['googleusercontent.com', 'cdn'], ['bunnycdn.com', 'cdn'],
  ['b-cdn.net', 'cdn'], ['uploadthing.com', 'cdn'], ['utfs.io', 'cdn'], ['ytimg.com', 'cdn'], ['typekit.net', 'cdn'],
  // AI
  ['openai.com', 'ai'], ['anthropic.com', 'ai'], ['generativelanguage.googleapis.com', 'ai'], ['aiplatform.googleapis.com', 'ai'],
  ['mistral.ai', 'ai'], ['groq.com', 'ai'], ['cohere.ai', 'ai'], ['cohere.com', 'ai'], ['replicate.com', 'ai'],
  ['together.xyz', 'ai'], ['huggingface.co', 'ai'], ['openrouter.ai', 'ai'], ['perplexity.ai', 'ai'], ['deepseek.com', 'ai'],
  ['fireworks.ai', 'ai'], ['x.ai', 'ai'], ['elevenlabs.io', 'ai'], ['openai.azure.com', 'ai'],
];

// Keyword fallback, checked in this order. Patterns run on the host with the TLD removed.
// Analytics comes before cdn so 'cdn.statpixel.test' is analytics; 'static' never means stats.
const KEYWORDS = [
  ['payments', /stripe|paypal|braintree|adyen|klarna|paddle|lemonsqueezy|billing|checkout|payment|(?:^|[.-])pay|pay(?:[.-]|$)|razorpay|invoice/],
  ['email', /mail|sendgrid|postmark|resend|smtp|(?:^|[.-])ses(?:[.-]|$)|newsletter/],
  ['analytics', /analytics|segment|mixpanel|posthog|amplitude|sentry|datadog|plausible|hotjar|telemetry|metrics|track|pixel|beacon|(?:^|[.-])stats(?:[.-]|$)|insights|collect|tagmanager|(?:^|[.-])rum(?:[.-]|$)|(?:^|[.-])logs?(?:[.-]|$)/],
  ['maps', /maps?(?:[.-]|$)|(?:^|[.-])map|mapbox|geo|tiles?(?:[.-]|$)|(?:^|[.-])tiles?|(?:^|[.-])osm(?:[.-]|$)|nominatim/],
  ['auth', /auth|clerk|login|signin|(?:^|[.-])sso(?:[.-]|$)|identity|okta|(?:^|[.-])accounts?(?:[.-]|$)|(?:^|[.-])id(?:[.-]|$)/],
  ['orders', /order|inventory|shop|cart|commerce|warehouse|fulfil|supabase|firestore|(?:^|[.-])store(?:[.-]|$)/],
  ['ai', /openai|anthropic|generativelanguage|mistral|groq|cohere|replicate|llm|gpt|inference|(?:^|[.-])ai(?:[.-]|$)/],
  ['cdn', /cdn|static|assets|(?:^|[.-])img|images|media|fonts|storage|blob|(?:^|[.-])files?(?:[.-]|$)|(?:^|[.-])s3(?:[.-]|$)/],
];

/** Lowercase, drop port, trailing dot and a leading wildcard label. */
function cleanHost(host) {
  let h = String(host ?? '').trim().toLowerCase();
  h = h.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '');
  if (h.startsWith('[')) h = h.replace(/\]:\d+$/, ']'); else h = h.replace(/:\d+$/, '');
  return h.replace(/\.$/, '').replace(/^\*\./, '');
}

/**
 * Guess a host's role from well-known domains, then from keywords in the host name.
 * @param {string} host
 * @returns {Role}
 */
export function guessRole(host) {
  const h = cleanHost(host);
  if (!h) return 'other';
  let best = null;
  for (const [suffix, role] of DOMAINS) {
    if ((h === suffix || h.endsWith(`.${suffix}`)) && (!best || suffix.length > best[0].length)) best = [suffix, role];
  }
  if (best) return /** @type {Role} */ (best[1]);
  // AWS SES endpoints look like email.us-east-1.amazonaws.com or email-smtp.eu-west-1.amazonaws.com.
  if (/^(?:email|email-smtp)\.[a-z0-9-]+\.amazonaws\.com$/.test(h)) return 'email';
  if (/^cognito-(?:idp|identity)\.[a-z0-9-]+\.amazonaws\.com$/.test(h)) return 'auth';
  if (/^bedrock(?:-runtime)?\.[a-z0-9-]+\.amazonaws\.com$/.test(h)) return 'ai';
  if (/(?:^|\.)s3[.-][a-z0-9-]*\.?amazonaws\.com$/.test(h)) return 'cdn';
  // Keywords: ignore the last label (the TLD), so 'foo.ai' is not an AI service by name alone.
  const labels = h.split('.');
  const name = labels.length > 1 ? labels.slice(0, -1).join('.') : h;
  for (const [role, re] of KEYWORDS) if (re.test(name)) return /** @type {Role} */ (role);
  return 'other';
}

/**
 * The plain label for a role, e.g. 'payments company'.
 * @param {string} role
 */
export function roleLabel(role) {
  return ROLES[/** @type {Role} */ (role)] || ROLES.other;
}
