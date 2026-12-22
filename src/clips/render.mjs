import fs from 'node:fs/promises';
import path from 'node:path';
import {
  formatHostFault,
  normalizeVerdict,
  resolveHeadline,
  sanitizeLine,
} from './faults.mjs';
import { BAR_HEIGHT } from './ffmpeg.mjs';
import { formatSpeed } from './timeline.mjs';

const VERDICT_COLORS = {
  fail: '#B91C1C',
  warn: '#B45309',
  pass: '#15803D',
  info: '#3F3F46',
};

const EVENT_COLORS = {
  cut: '#B91C1C',
  'step-failed': '#B91C1C',
  finding: '#B91C1C',
  retry: '#B45309',
  reload: '#B45309',
  end: '#18181B',
  step: '#18181B',
};

const BAR_TEMPLATE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    overflow: hidden;
    background: #F6F3EC;
    color: #18181B;
    font-family: "DejaVu Sans", "Liberation Sans", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  body.fixed, body.fixed #bar { height: 100%; }
  #bar {
    width: 100%;
    background: #F6F3EC;
    border-bottom: 2px solid #D4CEC2;
    padding: 10px 22px 12px 22px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 6px;
  }
  .top-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    min-width: 0;
  }
  .host-fault {
    min-width: 0;
    flex: 1 1 auto;
    font-size: 19px;
    line-height: 1.3;
    color: #44403C;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  #host-text { font-weight: 700; color: #18181B; }
  .meta-right {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  #speed-badge {
    display: none;
    align-items: center;
    gap: 6px;
    background: #18181B;
    color: #F6F3EC;
    padding: 2px 9px;
    border-radius: 3px;
    font-family: "DejaVu Sans Mono", monospace;
    font-size: 17px;
    font-weight: 700;
    line-height: 1.3;
  }
  #speed-badge.visible { display: inline-flex; }
  #clock-text {
    font-family: "DejaVu Sans Mono", monospace;
    font-size: 21px;
    font-weight: 700;
    color: #18181B;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }
  .bottom-row {
    display: flex;
    align-items: flex-start;
    min-width: 0;
  }
  #live-wrap {
    display: flex;
    align-items: flex-start;
    gap: 11px;
    min-width: 0;
    flex: 1 1 auto;
  }
  #live-wrap.hidden { display: none; }
  #event-dot {
    width: 12px;
    height: 12px;
    margin-top: 9px;
    flex: 0 0 auto;
    background: #18181B;
  }
  #caption-text, #headline-text {
    font-size: 25px;
    font-weight: 700;
    color: #18181B;
    line-height: 1.25;
    min-width: 0;
    flex: 1 1 auto;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  #verdict-wrap {
    display: none;
    align-items: flex-start;
    gap: 14px;
    min-width: 0;
    flex: 1 1 auto;
  }
  #verdict-wrap.visible { display: flex; }
  #verdict-badge {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 4px 12px;
    border-radius: 3px;
    color: #FFFFFF;
    background: #3F3F46;
    font-size: 18px;
    font-weight: 700;
    letter-spacing: 0.04em;
    line-height: 1.2;
  }
  .verdict-icon { display: none; }
  .verdict-icon.active { display: block; }
  @media (max-width: 699px) {
    #bar { padding: 8px 12px 10px; gap: 4px; }
    .host-fault { font-size: 14px; }
    #clock-text { font-size: 16px; }
    #speed-badge { font-size: 14px; padding: 1px 6px; }
    #caption-text, #headline-text { font-size: 18px; }
    #event-dot { width: 9px; height: 9px; margin-top: 7px; }
    #verdict-badge { font-size: 14px; padding: 3px 8px; }
    #verdict-wrap { gap: 10px; }
  }
</style>
</head>
<body>
  <div id="bar">
    <div class="top-row">
      <div class="host-fault"><span id="prefix-text"></span> <span id="host-text"></span> <span id="fault-text"></span></div>
      <div class="meta-right">
        <span id="speed-badge">
          <svg width="16" height="12" viewBox="0 0 14 12" aria-hidden="true">
            <polygon points="0,1 6.5,6 0,11" fill="currentColor"></polygon>
            <polygon points="7,1 13.5,6 7,11" fill="currentColor"></polygon>
          </svg>
          <span id="speed-text"></span>
        </span>
        <span id="clock-text">00:00.0</span>
      </div>
    </div>
    <div class="bottom-row">
      <div id="live-wrap">
        <span id="event-dot"></span>
        <span id="caption-text"></span>
      </div>
      <div id="verdict-wrap">
        <span id="verdict-badge">
          <svg id="icon-fail" class="verdict-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 3.5 L12.5 12.5 M12.5 3.5 L3.5 12.5" stroke="currentColor" stroke-width="2.5" stroke-linecap="square"></path>
          </svg>
          <svg id="icon-warn" class="verdict-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2 L14.5 13.5 L1.5 13.5 Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"></path>
            <line x1="8" y1="6.2" x2="8" y2="9.7" stroke="currentColor" stroke-width="1.9" stroke-linecap="square"></line>
            <rect x="7.05" y="10.9" width="1.9" height="1.7" fill="currentColor"></rect>
          </svg>
          <svg id="icon-pass" class="verdict-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.8 8.4 L6.4 12 L13.2 4.4" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square"></path>
          </svg>
          <svg id="icon-info" class="verdict-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="4" fill="currentColor"></circle>
          </svg>
          <span id="verdict-word"></span>
        </span>
        <span id="headline-text"></span>
      </div>
    </div>
  </div>
</body>
</html>`;

const PLACEHOLDER_TEMPLATE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: #22211E;
    color: #EAE4D7;
    font-family: "DejaVu Sans", "Liberation Sans", sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 40px;
  }
  .card {
    max-width: 780px;
    border: 2px solid #44403C;
    background: #2A2926;
    padding: 36px 42px;
    text-align: left;
  }
  .eyebrow {
    font-size: 18px;
    font-weight: 700;
    color: #D6D0C4;
    margin-bottom: 12px;
  }
  #ph-title {
    font-size: 30px;
    font-weight: 700;
    color: #F6F3EC;
    margin-bottom: 14px;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  #ph-sub {
    font-size: 20px;
    color: #D6D0C4;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
</style>
</head>
<body>
  <div class="card">
    <div class="eyebrow">No video was recorded for this case.</div>
    <div id="ph-title"></div>
    <div id="ph-sub"></div>
  </div>
</body>
</html>`;

const STRIP_TEMPLATE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    background: #E6E0D4;
    color: #18181B;
    font-family: "DejaVu Sans", "Liberation Sans", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  #sheet {
    width: 100%;
    background: #E6E0D4;
  }
  #header {
    background: #F6F3EC;
    border-bottom: 2px solid #CFC8BA;
    border-left: 8px solid #3F3F46;
    padding: 14px 22px 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .hdr-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-width: 0;
  }
  .hdr-left {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
    flex: 1 1 auto;
    font-size: 17px;
  }
  #hdr-journey {
    font-weight: 700;
    color: #57534E;
    flex: 0 0 auto;
    max-width: 30%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #hdr-sep {
    color: #A8A29E;
    flex: 0 0 auto;
  }
  #hdr-host-fault {
    font-weight: 700;
    color: #18181B;
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #hdr-duration {
    font-family: "DejaVu Sans Mono", monospace;
    font-size: 16px;
    font-weight: 700;
    color: #57534E;
    flex: 0 0 auto;
  }
  .hdr-bottom {
    display: flex;
    align-items: center;
    gap: 14px;
    min-width: 0;
  }
  #hdr-verdict {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 5px 13px;
    border-radius: 5px;
    color: #FFFFFF;
    background: #3F3F46;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 0.06em;
  }
  .verdict-icon { display: none; }
  .verdict-icon.active { display: block; }
  #hdr-headline {
    font-size: 22px;
    font-weight: 700;
    color: #18181B;
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #grid {
    padding: 16px;
    display: grid;
    gap: 16px;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  #grid.cols-1 { grid-template-columns: 1fr; }
  #grid.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #grid.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .card {
    background: #FFFFFF;
    border: 1px solid #C8C0B0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .thumb-wrap {
    width: 100%;
    background: #18181B;
    line-height: 0;
  }
  .thumb-wrap img {
    width: 100%;
    height: auto;
    display: block;
  }
  .card-foot {
    background: #F6F3EC;
    border-top: 1px solid #D4CEC2;
    padding: 10px 12px 11px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1 1 auto;
  }
  .card-meta {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .card-time {
    font-family: "DejaVu Sans Mono", monospace;
    font-size: 14px;
    font-weight: 700;
    color: #18181B;
    background: #E6E0D4;
    padding: 2px 7px;
    border-radius: 3px;
  }
  .card-tag {
    font-size: 14px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 3px;
    color: #FFFFFF;
    background: #57534E;
  }
  .card-tag.tag-danger { background: #B91C1C; }
  .card-tag.tag-warn { background: #B45309; }
  .card-tag.tag-pass { background: #15803D; }
  .card-tag.tag-ink { background: #18181B; }
  .card-caption {
    font-size: 16px;
    font-weight: 700;
    color: #18181B;
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
</style>
</head>
<body>
  <div id="sheet">
    <div id="header">
      <div class="hdr-top">
        <div class="hdr-left">
          <span id="hdr-journey"></span>
          <span id="hdr-sep">|</span>
          <span id="hdr-host-fault"></span>
        </div>
        <span id="hdr-duration"></span>
      </div>
      <div class="hdr-bottom">
        <span id="hdr-verdict">
          <svg id="s-icon-fail" class="verdict-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 3.5 L12.5 12.5 M12.5 3.5 L3.5 12.5" stroke="currentColor" stroke-width="2.5" stroke-linecap="square"></path>
          </svg>
          <svg id="s-icon-warn" class="verdict-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2 L14.5 13.5 L1.5 13.5 Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"></path>
            <line x1="8" y1="6.2" x2="8" y2="9.7" stroke="currentColor" stroke-width="1.9" stroke-linecap="square"></line>
            <rect x="7.05" y="10.9" width="1.9" height="1.7" fill="currentColor"></rect>
          </svg>
          <svg id="s-icon-pass" class="verdict-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.8 8.4 L6.4 12 L13.2 4.4" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square"></path>
          </svg>
          <svg id="s-icon-info" class="verdict-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="4" fill="currentColor"></circle>
          </svg>
          <span id="hdr-verdict-word"></span>
        </span>
        <span id="hdr-headline"></span>
      </div>
    </div>
    <div id="grid"></div>
  </div>
</body>
</html>`;

/**
 * Apply one bar state to the bar template. Runs inside the page; every text goes through textContent.
 * @param {{ isVerdict: boolean, clockText: string, speedText: string, captionText: string, eventColor: string,
 *   verdictKey: string, verdictWord: string, verdictColor: string, headlineText: string }} st
 */
function applyBarState(st) {
  const speedBadge = document.getElementById('speed-badge');
  document.getElementById('clock-text').textContent = st.clockText;
  document.getElementById('speed-text').textContent = st.speedText;
  speedBadge.classList.toggle('visible', Boolean(st.speedText));
  const liveWrap = document.getElementById('live-wrap');
  const verdictWrap = document.getElementById('verdict-wrap');
  liveWrap.classList.toggle('hidden', st.isVerdict);
  verdictWrap.classList.toggle('visible', st.isVerdict);
  if (st.isVerdict) {
    document.getElementById('verdict-badge').style.backgroundColor = st.verdictColor;
    document.getElementById('verdict-word').textContent = st.verdictWord;
    document.getElementById('headline-text').textContent = st.headlineText;
    for (const key of ['fail', 'warn', 'pass', 'info']) {
      const icon = document.getElementById(`icon-${key}`);
      if (icon) icon.classList.toggle('active', key === st.verdictKey);
    }
  } else {
    document.getElementById('event-dot').style.backgroundColor = st.eventColor;
    document.getElementById('caption-text').textContent = st.captionText;
  }
}

/** Smallest bar height; also the height used by the docs example (1280x720 page -> 1280x816 clip). */
const MIN_BAR_HEIGHT = BAR_HEIGHT;
/** Tallest bar allowed, so very narrow viewports still show mostly page. */
const MAX_BAR_HEIGHT = 200;

/**
 * Render all unique caption bar PNGs for a clip and write the ffmpeg ffconcat file.
 * The bar height is measured once (longest caption, wrapped to at most two lines) and then fixed
 * for every image, so text is never cut mid-word on narrow viewports.
 * Reuses PNGs whenever two slices produce the exact same visual bar state.
 * All untrusted case text is assigned via DOM textContent.
 *
 * @param {object} params
 * @param {import('playwright').Page} params.page
 * @param {number} params.width
 * @param {number} [params.height] - ignored; kept for callers. The height is measured.
 * @param {object} params.caseObj
 * @param {Array<{ durationMs: number, clockText: string, caption: string, eventType: string, speed: number, isVerdict: boolean }>} params.barSlices
 * @param {string} params.tmpDir
 * @returns {Promise<{ concatPath: string, uniqueImages: number, barHeight: number }>}
 */
export async function renderBarImages({
  page,
  width,
  caseObj,
  barSlices,
  tmpDir,
}) {
  await page.setViewportSize({ width, height: 600 });
  await page.setContent(BAR_TEMPLATE_HTML, { waitUntil: 'load' });
  // Static code only; case text is passed as data and assigned through textContent.
  await page.addScriptTag({ content: `window.applyBarState = ${applyBarState.toString()};` });

  const { prefix, host, faultPhrase } = formatHostFault(caseObj);
  const verdict = normalizeVerdict(caseObj);
  const verdictColor = VERDICT_COLORS[verdict.key] || VERDICT_COLORS.info;
  const headline = resolveHeadline(caseObj);

  // Set static host/fault once via textContent
  await page.evaluate(
    ({ prefixText, hostText, faultText }) => {
      document.getElementById('prefix-text').textContent = prefixText;
      document.getElementById('host-text').textContent = hostText;
      document.getElementById('fault-text').textContent = faultText;
    },
    { prefixText: prefix, hostText: host, faultText: faultPhrase }
  );

  const stateOf = (slice) => ({
    isVerdict: Boolean(slice.isVerdict),
    clockText: slice.clockText,
    speedText: slice.isVerdict ? '' : formatSpeed(slice.speed),
    captionText: slice.caption,
    eventColor: EVENT_COLORS[slice.eventType] || EVENT_COLORS.step,
    verdictKey: verdict.key,
    verdictWord: verdict.word,
    verdictColor,
    headlineText: headline,
  });

  // Measure pass: one state per distinct text, with the widest clock/badge, at natural height.
  const measureStates = [];
  const seenText = new Set();
  for (const slice of barSlices) {
    const st = stateOf(slice);
    const key = st.isVerdict ? `v:${headline}` : `c:${st.captionText}`;
    if (seenText.has(key)) continue;
    seenText.add(key);
    measureStates.push({ ...st, clockText: '00:00.0', speedText: st.isVerdict ? '' : '10.5x' });
  }
  const natural = await page.evaluate((states) => {
    let max = 0;
    for (const st of states) {
      window.applyBarState(st);
      max = Math.max(max, document.getElementById('bar').getBoundingClientRect().height);
    }
    return max;
  }, measureStates);
  let barHeight = Math.ceil(Math.min(MAX_BAR_HEIGHT, Math.max(MIN_BAR_HEIGHT, natural)));
  if (barHeight % 2) barHeight += 1;

  await page.setViewportSize({ width, height: barHeight });
  await page.evaluate(() => document.body.classList.add('fixed'));

  /** @type {Map<string, string>} */
  const imageCache = new Map();
  /** @type {Array<{ fileName: string, durationSec: number }>} */
  const entries = [];
  let imgCounter = 0;

  for (let i = 0; i < barSlices.length; i++) {
    const slice = barSlices[i];
    const st = stateOf(slice);
    const isLast = i === barSlices.length - 1;

    const stateKey = JSON.stringify([
      st.isVerdict ? 1 : 0,
      st.clockText,
      st.speedText,
      st.isVerdict ? verdict.key : slice.eventType,
      st.isVerdict ? headline : st.captionText,
    ]);

    let fileName = imageCache.get(stateKey);
    if (!fileName) {
      fileName = `bar_${String(imgCounter++).padStart(3, '0')}.png`;
      await page.evaluate((state) => window.applyBarState(state), st);
      await page.screenshot({ path: path.join(tmpDir, fileName), type: 'png' });
      imageCache.set(stateKey, fileName);
    }

    // Pad final verdict bar duration slightly so vstack shortest=1 ends cleanly on [vid] EOF
    const durationSec = Math.max(0.04, slice.durationMs / 1000) + (isLast ? 0.5 : 0);
    entries.push({ fileName, durationSec });
  }

  // Write ffmpeg concat demuxer manifest (repeat last file per ffconcat spec)
  const lines = ['ffconcat version 1.0'];
  for (const entry of entries) {
    lines.push(`file '${entry.fileName}'`);
    lines.push(`duration ${entry.durationSec.toFixed(3)}`);
  }
  if (entries.length > 0) {
    lines.push(`file '${entries[entries.length - 1].fileName}'`);
  }

  const concatPath = path.join(tmpDir, 'bars.ffconcat');
  await fs.writeFile(concatPath, lines.join('\n') + '\n', 'utf8');

  return { concatPath, uniqueImages: imageCache.size, barHeight };
}

/**
 * Render a clean fallback canvas when the source WebM is empty or has no decodable frames.
 *
 * @param {object} params
 * @param {import('playwright').Page} params.page
 * @param {number} params.width
 * @param {number} params.height
 * @param {object} params.caseObj
 * @param {string} params.outPath
 */
export async function renderPlaceholderFrame({
  page,
  width,
  height,
  caseObj,
  outPath,
}) {
  await page.setViewportSize({ width, height });
  await page.setContent(PLACEHOLDER_TEMPLATE_HTML, { waitUntil: 'load' });

  const { full } = formatHostFault(caseObj);
  const headline = resolveHeadline(caseObj);

  await page.evaluate(
    ({ title, sub }) => {
      document.getElementById('ph-title').textContent = title;
      document.getElementById('ph-sub').textContent = sub;
    },
    { title: headline, sub: full }
  );

  await page.screenshot({ path: outPath, type: 'png' });
}

/**
 * Render the contact sheet PNG (<= 1600px wide) of 4-6 keyframes with timestamps and captions.
 * All untrusted case text is assigned via DOM textContent.
 *
 * @param {object} params
 * @param {import('playwright').Page} params.page
 * @param {object} params.caseObj
 * @param {string} params.totalClockText
 * @param {Array<{ clockText: string, caption: string, tag: string, kind: string, imagePath: string }>} params.frames
 * @param {string} params.outPath
 * @param {number} [params.maxWidth=1560]
 */
export async function renderStrip({
  page,
  caseObj,
  totalClockText,
  frames,
  outPath,
  maxWidth = 1560,
}) {
  const sheetWidth = Math.min(1600, Math.max(640, frames.length <= 1 ? 960 : maxWidth));
  // Two columns keep each frame ~760 px wide, so page text stays legible to a person or a vision model.
  const cols = frames.length <= 1 ? 1 : 2;

  const { full: hostFaultFull } = formatHostFault(caseObj);
  const journey = sanitizeLine(caseObj?.journey, 80);
  const verdict = normalizeVerdict(caseObj);
  const verdictColor = VERDICT_COLORS[verdict.key] || VERDICT_COLORS.info;
  const headline = resolveHeadline(caseObj);

  // Convert extracted frame PNGs to data URIs so page.setContent needs no network or file:// access
  const framePayloads = await Promise.all(
    frames.map(async (f) => {
      const buf = await fs.readFile(f.imagePath);
      return {
        clockText: f.clockText,
        caption: f.caption,
        tag: f.tag,
        kind: f.kind,
        dataUri: `data:image/png;base64,${buf.toString('base64')}`,
      };
    })
  );

  await page.setViewportSize({ width: sheetWidth, height: 900 });
  await page.setContent(STRIP_TEMPLATE_HTML, { waitUntil: 'load' });

  await page.evaluate(
    ({
      journeyText,
      hostFaultText,
      durationText,
      verdictKey,
      verdictWord,
      verdictColor: vColor,
      headlineText,
      colsCount,
      items,
    }) => {
      const header = document.getElementById('header');
      const journeyEl = document.getElementById('hdr-journey');
      const sepEl = document.getElementById('hdr-sep');
      const hostFaultEl = document.getElementById('hdr-host-fault');
      const durEl = document.getElementById('hdr-duration');
      const verdictBadge = document.getElementById('hdr-verdict');
      const verdictWordEl = document.getElementById('hdr-verdict-word');
      const headlineEl = document.getElementById('hdr-headline');
      const grid = document.getElementById('grid');

      header.style.borderLeftColor = vColor;
      if (journeyText) {
        journeyEl.textContent = journeyText;
        sepEl.style.display = '';
      } else {
        journeyEl.textContent = '';
        sepEl.style.display = 'none';
      }
      hostFaultEl.textContent = hostFaultText;
      durEl.textContent = `Duration ${durationText}`;

      verdictBadge.style.backgroundColor = vColor;
      verdictWordEl.textContent = verdictWord;
      headlineEl.textContent = headlineText;
      for (const key of ['fail', 'warn', 'pass', 'info']) {
        const icon = document.getElementById(`s-icon-${key}`);
        if (icon) icon.classList.toggle('active', key === verdictKey);
      }

      grid.className = `cols-${colsCount}`;
      grid.textContent = '';

      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'card';

        const thumbWrap = document.createElement('div');
        thumbWrap.className = 'thumb-wrap';
        const img = document.createElement('img');
        img.src = item.dataUri;
        img.alt = '';
        thumbWrap.appendChild(img);

        const foot = document.createElement('div');
        foot.className = 'card-foot';

        const meta = document.createElement('div');
        meta.className = 'card-meta';

        const timeEl = document.createElement('span');
        timeEl.className = 'card-time';
        timeEl.textContent = item.clockText;
        meta.appendChild(timeEl);

        if (item.tag) {
          const tagEl = document.createElement('span');
          tagEl.className = 'card-tag';
          if (item.kind === 'cut' || item.kind === 'step-failed' || item.tag === 'Fail') {
            tagEl.classList.add('tag-danger');
          } else if (item.kind === 'retry' || item.kind === 'reload' || item.tag === 'Warn') {
            tagEl.classList.add('tag-warn');
          } else if (item.kind === 'end') {
            if (verdictKey === 'fail') tagEl.classList.add('tag-danger');
            else if (verdictKey === 'warn') tagEl.classList.add('tag-warn');
            else if (verdictKey === 'pass') tagEl.classList.add('tag-pass');
            else tagEl.classList.add('tag-ink');
          } else {
            tagEl.classList.add('tag-ink');
          }
          tagEl.textContent = item.tag;
          meta.appendChild(tagEl);
        }

        const cap = document.createElement('div');
        cap.className = 'card-caption';
        cap.textContent = item.caption;

        foot.appendChild(meta);
        foot.appendChild(cap);
        card.appendChild(thumbWrap);
        card.appendChild(foot);
        grid.appendChild(card);
      }
    },
    {
      journeyText: journey,
      hostFaultText: hostFaultFull,
      durationText: totalClockText,
      verdictKey: verdict.key,
      verdictWord: verdict.word,
      verdictColor,
      headlineText: headline,
      colsCount: cols,
      items: framePayloads,
    }
  );

  // Wait for all data-URI images to decode so screenshot height is exact
  await page.evaluate(async () => {
    const imgs = Array.from(document.querySelectorAll('img'));
    await Promise.all(
      imgs.map((img) =>
        img.complete && img.naturalWidth > 0
          ? Promise.resolve()
          : new Promise((res) => {
              img.addEventListener('load', res, { once: true });
              img.addEventListener('error', res, { once: true });
            })
      )
    );
  });

  const sheetEl = page.locator('#sheet');
  await sheetEl.screenshot({ path: outPath, type: 'png' });
}
