// Read what the user sees: visible text, controls, busy indicators, messages. Works on a page stuck loading.

export const SAMPLE_GAP_MS = 700;
const EVAL_CAP_MS = 2000;
export const CURSOR_ATTR = 'data-deadtest-cursor';

/**
 * Runs inside the page. Must not throw and must not touch the app's state.
 * @param {{cursorAttr:string}} arg
 */
function pageSample({ cursorAttr }) {
  const out = { url: location.href, title: '', text: '', controls: 0, busy: [], messages: [], painted: true };
  try { out.title = String(document.title || '').slice(0, 300); } catch {}
  // A committed document that has not painted yet is not what the user sees: the browser still shows the
  // previous page (paint holding) or nothing at all.
  try { out.painted = document.readyState === 'complete' || performance.getEntriesByType('paint').length > 0; } catch {}
  const root = document.body || document.documentElement;
  if (!root) return out;
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const cache = new Map();

  const opCache = new Map();
  /** effective opacity: own opacity times every ancestor's */
  function opacityOf(el) {
    if (!el || el.nodeType !== 1) return 1;
    let o = opCache.get(el);
    if (o === undefined) {
      const own = parseFloat(getComputedStyle(el).opacity);
      o = (Number.isNaN(own) ? 1 : own) * opacityOf(el.parentElement);
      opCache.set(el, o);
    }
    return o;
  }

  const isCursor = (el) => { try { return !!el.closest(`[${cursorAttr}]`); } catch { return false; } };

  /** visible: rendered, non-zero size, not transparent, not hidden. inViewport additionally requires overlap with the viewport. */
  function visible(el, inViewport) {
    if (!el || el.nodeType !== 1) return false;
    let v = cache.get(el);
    if (v === undefined) {
      v = false;
      try {
        if (!isCursor(el)) {
          const okCheck = typeof el.checkVisibility === 'function'
            ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })
            : true;
          if (okCheck) {
            const st = getComputedStyle(el);
            if (st.display !== 'none' && st.visibility !== 'hidden' && st.visibility !== 'collapse') {
              if (opacityOf(el) >= 0.1) {
                const r = el.getBoundingClientRect();
                v = r.width >= 1 && r.height >= 1 ? { r } : false;
              }
            }
          }
        }
      } catch { v = false; }
      cache.set(el, v);
    }
    if (!v) return false;
    if (!inViewport) return true;
    const r = v.r;
    return r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh;
  }

  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  // visible text
  const parts = [];
  let len = 0;
  try {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return NodeFilter.FILTER_REJECT;
        return /\S/.test(n.nodeValue || '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let n; let count = 0;
    while ((n = walker.nextNode()) && len < 8200 && count++ < 20000) {
      if (!visible(n.parentElement, false)) continue;
      const t = norm(n.nodeValue);
      if (t) { parts.push(t); len += t.length + 1; }
    }
    // values of visible text inputs and buttons count as text the user sees
  } catch {}
  out.text = norm(parts.join(' ')).slice(0, 8000);

  // controls
  try {
    const sel = 'a[href],button,input:not([type=hidden]),select,textarea,img,svg[role=img],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[contenteditable=""],[contenteditable=true]';
    let c = 0;
    for (const el of root.querySelectorAll(sel)) { if (visible(el, false)) c++; if (c > 5000) break; }
    out.controls = c;
  } catch {}

  // busy indicators: must be really visible, in the viewport
  const busy = [];
  const addBusy = (label) => { label = norm(label).slice(0, 60); if (label && !busy.includes(label) && busy.length < 8) busy.push(label); };
  const BUSY_TOKEN = /(^|[-_])(spinner|spinning|loading|loader|skeleton|throbber)([-_]|$)/i;
  const BUSY_TEXT = /^(loading|processing|placing (your )?order|please wait|submitting|saving|sending|paying|verifying|signing in|logging in|one moment|hang tight|working on it|redirecting)\b[\s\S]{0,30}$/i;
  try {
    for (const el of root.querySelectorAll('[aria-busy=true],[role=progressbar]')) {
      if (!visible(el, true)) continue;
      const lbl = el.getAttribute('aria-label') || (norm(el.textContent).length <= 40 ? norm(el.textContent) : '');
      addBusy(lbl || (el.getAttribute('role') === 'progressbar' ? 'progress bar' : 'busy'));
    }
    let scanned = 0;
    for (const el of root.querySelectorAll('[class],[id]')) {
      if (scanned++ > 20000) break;
      const tokens = [];
      try { tokens.push(...(el.classList ? [...el.classList] : [])); } catch {}
      if (el.id) tokens.push(el.id);
      const hit = tokens.find((tk) => BUSY_TOKEN.test(tk));
      if (!hit || !visible(el, true)) continue;
      const m = BUSY_TOKEN.exec(hit);
      const own = norm(el.textContent);
      addBusy(el.getAttribute('aria-label') || (own && own.length <= 40 ? own : m[2].toLowerCase()));
    }
    // short visible text such as "Loading…", "Placing order…"
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n; let count = 0;
    while ((n = walker.nextNode()) && count++ < 20000) {
      const t = norm(n.nodeValue);
      if (!t || t.length > 45) continue;
      const p = n.parentElement;
      if (!p || p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.tagName === 'OPTION') continue;
      const whole = norm(p.textContent);
      if (whole.length > 45) continue;
      if (!BUSY_TEXT.test(whole) || !visible(p, true)) continue;
      addBusy(whole);
    }
  } catch {}
  out.busy = busy;

  // messages: visible alert / status / error / notice elements
  const messages = [];
  try {
    const sel = [
      '[role=alert]', '[role=status]', '[role=alertdialog]', '[aria-live=assertive]', '[aria-live=polite]', 'output',
      '[class*=error]', '[class*=Error]', '[class*=alert]', '[class*=Alert]', '[class*=notice]', '[class*=toast]', '[class*=Toast]',
      '[class*=warning]', '[class*=banner]', '[class*=flash]', '[class*=snackbar]', '[class*=message]',
      '[id*=error]', '[data-testid*=error]', '[data-testid*=banner]', '[data-testid*=alert]', '[data-testid*=message]',
    ].join(',');
    const picked = [];
    for (const el of root.querySelectorAll(sel)) {
      if (picked.some((p) => p.contains(el))) continue;
      if (!visible(el, false)) continue;
      const t = norm(el.innerText || el.textContent);
      if (!t || t.length > 600) continue;
      picked.push(el);
      if (!messages.includes(t)) messages.push(t.slice(0, 300));
      if (messages.length >= 20) break;
    }
  } catch {}
  out.messages = messages;
  return out;
}

const empty = (url, title = '', painted = false) => ({ url, title, text: '', controls: 0, busy: [], messages: [], painted });
export const STILL_LOADING = 'page still loading';

async function sample(page, capMs = EVAL_CAP_MS) {
  let url = '';
  try { url = page.url(); } catch {}
  if (page.isClosed?.()) return null;
  let timer;
  try {
    const p = page.evaluate(pageSample, { cursorAttr: CURSOR_ATTR });
    p.catch(() => {});
    return await Promise.race([p, new Promise((r) => { timer = setTimeout(() => r(null), capMs); })]) || empty(url);
  } catch {
    return empty(url);
  } finally {
    clearTimeout(timer);
  }
}

/** Has the current document painted anything yet? false when it cannot be told quickly. */
export async function isPainted(page, capMs = 1000) {
  const s = await sample(page, capMs);
  return !!s?.painted;
}

const PAINTED_BINDING = '__deadtestPainted';

/**
 * Remember what the screen showed when the previous document went away, so a navigation that commits but
 * never paints can be observed as the user sees it: the old page, frozen, with the browser still loading.
 * The old document reports itself on `beforeunload` (a `pagehide` binding call is lost with the document). Install before the page is created.
 * @param {import('playwright').BrowserContext} context
 * @returns {Promise<{last: () => object|null}>}
 */
export async function trackPainted(context) {
  let last = null;
  await context.exposeBinding(PAINTED_BINDING, ({ frame }, state) => {
    try { if (frame === frame.page().mainFrame() && state && state.painted && (state.text || state.controls)) last = state; } catch {}
  });
  await context.addInitScript({
    content: `(() => { try {
      if (window.top !== window) return;
      const sample = ${pageSample.toString()};
      addEventListener('beforeunload', () => {
        try { const f = window[${JSON.stringify(PAINTED_BINDING)}]; if (typeof f === 'function') f(sample({ cursorAttr: ${JSON.stringify(CURSOR_ATTR)} })); } catch {}
      }, { capture: true });
    } catch {} })();`,
  });
  return { last: () => last };
}

/** The address as it may be saved: query strings and fragments carry login codes and tokens. */
const plainUrl = (u) => String(u || '').split(/[?#]/)[0];

/**
 * Observe the page as it stands. Samples twice ~700 ms apart: a busy indicator only counts if it is there both times.
 * Never throws; capped at about 2 x 2 s + gap even when the page is stuck loading.
 * @param {import('playwright').Page} page
 * @param {{now?:() => number, gapMs?:number, lastPainted?:() => object|null}} [opts]
 * @returns {Promise<{t:number, url:string, title:string, text:string, controls:number, busy:string[], messages:string[]}>}
 */
export async function observePage(page, { now = () => 0, gapMs = SAMPLE_GAP_MS, lastPainted } = {}) {
  const a = await sample(page);
  await new Promise((r) => setTimeout(r, gapMs));
  const b = await sample(page);
  const t = now();
  let last = b || a || empty((() => { try { return page.url(); } catch { return ''; } })());
  let busy = a && b ? b.busy.filter((x) => a.busy.includes(x)) : [];
  if (a && b && !a.painted && !b.painted) {
    // stuck before first paint: the screen shows the previous page (if any) and the browser's loading indicator
    const prev = lastPainted?.() || null;
    if (prev) last = { ...prev, url: last.url };
    busy = [STILL_LOADING, ...(prev ? [] : busy)];
  }
  return { t, url: plainUrl(last.url), title: last.title, text: last.text, controls: last.controls, busy, messages: last.messages };
}
