// A fake mouse cursor with a click ripple, drawn into the page because Playwright's video has none.
// Closed shadow root, pointer-events none, aria-hidden, re-mounted if the app removes it, never throws into the app.
import { CURSOR_ATTR } from './observe.mjs';

function cursorMain(attr) {
  try {
    if (window.top !== window) return;
    if (window.__deadfreshCursor) return;
    Object.defineProperty(window, '__deadfreshCursor', { value: true, enumerable: false });
  } catch { return; }

  let host = null; let shadow = null; let arrow = null; let x = -100; let y = -100; let shown = false;

  function build() {
    host = document.createElement('deadfresh-cursor');
    host.setAttribute(attr, '');
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('style', 'all:initial !important;position:fixed !important;left:0 !important;top:0 !important;width:0 !important;height:0 !important;' +
      'overflow:visible !important;pointer-events:none !important;z-index:2147483647 !important;display:block !important;contain:layout style !important;');
    shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = '<style>' +
      ':host{all:initial}' +
      '.c{position:fixed;left:0;top:0;width:22px;height:22px;pointer-events:none;will-change:transform;transition:transform 60ms linear;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}' +
      '.c[hidden]{display:none}' +
      '.r{position:fixed;width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:50%;border:3px solid rgba(255,64,64,.95);background:rgba(255,64,64,.25);pointer-events:none;' +
      'animation:deadfresh-ripple 650ms ease-out forwards}' +
      '@keyframes deadfresh-ripple{from{transform:scale(.3);opacity:1}to{transform:scale(1.6);opacity:0}}' +
      '</style>' +
      '<svg class="c" hidden viewBox="0 0 22 22" xmlns="http://www.w3.org/2000/svg"><path d="M2 1 L2 18 L6.5 13.8 L9.6 20.6 L12.6 19.3 L9.6 12.6 L15.6 12.6 Z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    arrow = shadow.querySelector('.c');
  }

  function mount() {
    try {
      if (!host) build();
      const root = document.documentElement;
      if (!root || !document.body) return;
      if (!host.isConnected) root.appendChild(host);
    } catch {}
  }

  function place() {
    if (!arrow) return;
    arrow.style.transform = `translate(${x}px, ${y}px)`;
    if (!shown) { shown = true; arrow.removeAttribute('hidden'); }
  }

  const onMove = (e) => {
    try { if (!e.isTrusted) return; x = e.clientX; y = e.clientY; mount(); place(); } catch {}
  };
  const onDown = (e) => {
    try {
      if (!e.isTrusted) return;
      x = e.clientX; y = e.clientY; mount(); place();
      const r = document.createElement('div');
      r.className = 'r';
      r.style.left = `${x}px`; r.style.top = `${y}px`;
      shadow.appendChild(r);
      setTimeout(() => { try { r.remove(); } catch {} }, 700);
    } catch {}
  };
  try {
    window.addEventListener('mousemove', onMove, { capture: true, passive: true });
    window.addEventListener('pointermove', onMove, { capture: true, passive: true });
    window.addEventListener('mousedown', onDown, { capture: true, passive: true });
  } catch {}

  // keep it mounted through re-renders that replace <html>'s children or the body
  try {
    let scheduled = false;
    const mo = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => { scheduled = false; if (host && !host.isConnected) mount(); }, 50);
    });
    const watch = () => { try { if (document.documentElement) mo.observe(document.documentElement, { childList: true }); } catch {} };
    watch();
    document.addEventListener('readystatechange', () => { watch(); mount(); });
    document.addEventListener('DOMContentLoaded', () => { watch(); mount(); });
  } catch {}
  try { setInterval(() => { if (!host || !host.isConnected) mount(); }, 500); } catch {}
  mount();
}

/** Source of the init script. */
export const CURSOR_SCRIPT = `(${cursorMain.toString()})(${JSON.stringify(CURSOR_ATTR)});`;

/**
 * Install the cursor into every page of a browser context.
 * @param {import('playwright').BrowserContext} context
 */
export async function installCursor(context) {
  await context.addInitScript({ content: CURSOR_SCRIPT });
}
