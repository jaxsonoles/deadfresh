// Environment variables that route a child process through the proxy and trust our CA.

// No bracketed '[::1]': httpx turns it into an unparsable pattern and refuses to start.
// The proxy passes loopback through anyway, so a client that misses an entry still works.
const NO_PROXY = 'localhost,127.0.0.1,::1,0.0.0.0';

/**
 * @param {string} proxyUrl e.g. http://127.0.0.1:12345
 * @param {{certPath:string, bundlePath:string}} [ca]
 * @returns {Record<string,string>}
 */
export function proxyEnv(proxyUrl, ca) {
  /** @type {Record<string,string>} */
  const env = {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY,
    no_proxy: NO_PROXY,
    NODE_USE_ENV_PROXY: '1',
    DEADFRESH: '1',
  };
  if (ca) {
    env.NODE_EXTRA_CA_CERTS = ca.certPath;
    env.SSL_CERT_FILE = ca.bundlePath;
    env.REQUESTS_CA_BUNDLE = ca.bundlePath;
    env.CURL_CA_BUNDLE = ca.bundlePath;
    env.GIT_SSL_CAINFO = ca.bundlePath;
  }
  return env;
}
