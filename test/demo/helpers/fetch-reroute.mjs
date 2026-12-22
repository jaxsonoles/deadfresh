const providersBase = process.env.TEST_PROVIDERS_URL;

if (providersBase) {
  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = function reroutedFetch(input, init) {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return originalFetch(input, init);
    }

    if (!parsed.hostname.endsWith('.test')) {
      return originalFetch(input, init);
    }

    const targetUrl = new URL(parsed.pathname + parsed.search, providersBase);
    const headers = new Headers(
      (init && init.headers) || (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined)
    );
    headers.set('x-forwarded-host', parsed.hostname);

    const nextInit = {
      ...(typeof input !== 'string' && !(input instanceof URL)
        ? { method: input.method, body: input.body }
        : {}),
      ...(init || {}),
      headers,
    };

    return originalFetch(targetUrl, nextInit);
  };
}
