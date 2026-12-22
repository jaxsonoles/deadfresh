import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { makeClip } from '../../src/clips/index.mjs';

const execFileAsync = promisify(execFile);

/**
 * Run ffprobe and return parsed JSON format + streams.
 * @param {string} filePath
 */
async function ffprobeJson(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-show_format',
    '-show_streams',
    '-of',
    'json',
    filePath,
  ]);
  return JSON.parse(stdout);
}

/**
 * Verify moov atom appears before mdat atom (+faststart).
 * @param {string} mp4Path
 */
async function hasFaststart(mp4Path) {
  const buf = await fs.readFile(mp4Path);
  const moovIdx = buf.indexOf(Buffer.from('moov'));
  const mdatIdx = buf.indexOf(Buffer.from('mdat'));
  return moovIdx !== -1 && mdatIdx !== -1 && moovIdx < mdatIdx;
}

/**
 * Record a real Playwright WebM from a small inline shop checkout page.
 * @param {import('playwright').Browser} browser
 * @param {string} dir
 * @param {{ width?: number, height?: number, waitMs?: number, scenario?: 'double-charge'|'raw-error'|'polite-fail'|'short' }} [opts]
 */
async function recordTestWebm(
  browser,
  dir,
  { width = 1280, height = 720, waitMs = 3600, scenario = 'double-charge' } = {}
) {
  const context = await browser.newContext({
    viewport: { width, height },
    recordVideo: { dir, size: { width, height } },
  });
  const page = await context.newPage();

  const html = `<!doctype html>
  <html>
  <head>
    <meta charset="utf-8">
    <style>
      body { font-family: "DejaVu Sans", sans-serif; margin: 0; background: #fafaf9; color: #1c1917; }
      header { background: #14532d; color: #fff; padding: 18px 32px; display: flex; justify-content: space-between; align-items: center; }
      main { max-width: 760px; margin: 40px auto; background: #fff; border: 1px solid #d6d3d1; padding: 32px; border-radius: 6px; }
      h1 { margin: 0 0 8px; font-size: 28px; }
      .item { display: flex; justify-content: space-between; padding: 14px 0; border-bottom: 1px solid #e7e5e4; font-size: 18px; }
      .total { display: flex; justify-content: space-between; padding: 18px 0; font-size: 22px; font-weight: 700; }
      button { background: #15803d; color: #fff; border: 0; padding: 14px 28px; font-size: 18px; font-weight: 700; border-radius: 6px; cursor: pointer; }
      button:disabled { opacity: 0.6; }
      #status { margin-top: 20px; padding: 16px; border-radius: 6px; font-size: 18px; display: none; }
      #status.busy { display: block; background: #fef3c7; color: #92400e; border: 1px solid #f59e0b; }
      #status.err { display: block; background: #fee2e2; color: #991b1b; border: 1px solid #ef4444; }
      #status.ok { display: block; background: #dcfce7; color: #166534; border: 1px solid #22c55e; }
      #charges { margin-top: 14px; font-family: "DejaVu Sans Mono", monospace; font-size: 16px; color: #7f1d1d; }
    </style>
  </head>
  <body>
    <header>
      <strong style="font-size:22px">Greenfork Co-op</strong>
      <span>Cart: 2 items</span>
    </header>
    <main>
      <h1>Checkout</h1>
      <div class="item"><span>Organic Carrots (2 lb)</span><span>$6.50</span></div>
      <div class="item"><span>Sourdough Loaf</span><span>$7.50</span></div>
      <div class="total"><span>Total</span><span>$14.00</span></div>
      <button id="pay">Pay $14.00</button>
      <div id="status"></div>
      <div id="charges"></div>
    </main>
  </body>
  </html>`;

  const startedAt = Date.now();
  await page.setContent(html);
  await page.waitForTimeout(700);

  if (scenario === 'short') {
    await page.waitForTimeout(800);
    const videoPath = await page.video().path();
    await context.close();
    return { videoPath, marks: {} };
  }

  const marks = {};
  marks.pay1 = Date.now() - startedAt;
  await page.click('#pay');
  await page.evaluate(() => {
    const s = document.getElementById('status');
    s.className = 'busy';
    s.textContent = 'Processing payment with api.paylane.test...';
  });

  await page.waitForTimeout(450);
  marks.cut = Date.now() - startedAt;

  // Idle wait (should trigger speed-up when waitMs > 2000)
  await page.waitForTimeout(waitMs);

  if (scenario === 'double-charge') {
    marks.retry = Date.now() - startedAt;
    await page.click('#pay');
    await page.evaluate(() => {
      const s = document.getElementById('status');
      s.className = 'err';
      s.textContent = 'Payment timed out. Please try again.';
      const c = document.getElementById('charges');
      c.textContent = 'Ledger: 2 charges recorded ($14.00 + $14.00 = $28.00) - no order created';
    });
    await page.waitForTimeout(600);
    marks.finding = Date.now() - startedAt;
    await page.waitForTimeout(700);
  } else if (scenario === 'raw-error') {
    await page.evaluate(() => {
      const s = document.getElementById('status');
      s.className = 'err';
      s.textContent = 'SyntaxError: Unexpected token < in JSON at position 0 [object Object]';
    });
    marks.finding = Date.now() - startedAt;
    await page.waitForTimeout(700);
  } else if (scenario === 'polite-fail') {
    await page.evaluate(() => {
      const s = document.getElementById('status');
      s.className = 'err';
      s.textContent = 'Payment service is temporarily unavailable. Your cart is saved and you were not charged.';
    });
    await page.waitForTimeout(700);
  }

  const videoPath = await page.video().path();
  await context.close();
  return { videoPath, marks };
}

describe('makeClip integration tests', () => {
  /** @type {import('playwright').Browser} */
  let browser;
  let rootTmp;

  before(async () => {
    rootTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'deadfresh-clips-test-'));
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    if (browser) await browser.close();
    if (rootTmp) await fs.rm(rootTmp, { recursive: true, force: true });
  });

  it('builds a full fail clip with caption bar above video, speed-up, ~1.8s hold, poster, and strip', async () => {
    const recDir = path.join(rootTmp, 'rec-main');
    const outDir = path.join(rootTmp, 'out-main');
    await fs.mkdir(recDir, { recursive: true });

    const { videoPath, marks } = await recordTestWebm(browser, recDir, {
      width: 1280,
      height: 720,
      waitMs: 3800,
      scenario: 'double-charge',
    });

    const rawProbe = await ffprobeJson(videoPath);
    const rawDurSec = Number(rawProbe.format.duration);

    const caseObj = {
      id: 'checkout--api.paylane.test--ghost',
      journey: 'Checkout',
      host: 'api.paylane.test',
      fault: 'ghost',
      verdict: 'fail',
      headline: 'Customer is charged twice',
      events: [
        { t: 100, type: 'step', text: 'Open the shop' },
        { t: marks.pay1, type: 'step', text: 'User presses Pay' },
        { t: marks.cut, type: 'cut', text: 'api.paylane.test reply lost' },
        { t: marks.retry, type: 'retry', text: 'User presses Pay again' },
        { t: marks.finding, type: 'finding', text: 'Charged twice ($28.00)' },
      ],
      findings: [
        {
          check: 'duplicate-write',
          severity: 'fail',
          title: 'Customer is charged twice',
          t: marks.finding,
        },
      ],
    };

    const t0 = Date.now();
    const result = await makeClip({ video: videoPath, case: caseObj, outDir, browser });
    const elapsedMs = Date.now() - t0;

    assert.equal(result.clip, 'clips/checkout--api.paylane.test--ghost.mp4');
    assert.equal(result.poster, 'posters/checkout--api.paylane.test--ghost.png');
    assert.equal(result.strip, 'strips/checkout--api.paylane.test--ghost.png');

    const absClip = path.join(outDir, result.clip);
    const absPoster = path.join(outDir, result.poster);
    const absStrip = path.join(outDir, result.strip);

    // Check MP4 with ffprobe
    const mp4Info = await ffprobeJson(absClip);
    const vStream = mp4Info.streams.find((s) => s.codec_type === 'video');
    assert.ok(vStream, 'MP4 must contain video stream');
    assert.equal(vStream.codec_name, 'h264');
    assert.equal(vStream.pix_fmt, 'yuv420p');
    assert.equal(vStream.width, 1280);
    assert.equal(vStream.height, 816, '1280x720 + 96px bar above = 1280x816');
    assert.equal(vStream.width % 2, 0);
    assert.equal(vStream.height % 2, 0);

    const outDurSec = Number(mp4Info.format.duration);
    assert.ok(outDurSec > 2.0 && outDurSec <= 20.0, `unexpected duration ${outDurSec}s`);
    // With ~3.8s idle wait sped up at 4x (saving ~2.5s+) plus 1.8s hold, output should be < raw + 1.4s
    assert.ok(
      outDurSec < rawDurSec + 1.4,
      `expected speedup to shorten clip: out=${outDurSec}s, raw=${rawDurSec}s`
    );

    assert.equal(await hasFaststart(absClip), true, 'MP4 must have faststart (moov before mdat)');

    // Time map beside the clip lets players seek by recording time through the sped-up wait
    const map = JSON.parse(await fs.readFile(path.join(outDir, 'clips/checkout--api.paylane.test--ghost.map.json'), 'utf8'));
    assert.ok(map.segments.some((sg) => sg.speed >= 4), 'expected a sped-up segment in the time map');
    const lastSeg = map.segments[map.segments.length - 1];
    const playMs = lastSeg.outStartMs + (lastSeg.srcEndMs - lastSeg.srcStartMs) / lastSeg.speed;
    assert.ok(Math.abs(playMs + map.holdMs - outDurSec * 1000) < 250, `map ${playMs + map.holdMs}ms vs clip ${outDurSec * 1000}ms`);

    // Verify hold at end: frames at (end - 1.4s) and (end - 0.15s) should be virtually identical
    const holdA = path.join(rootTmp, 'hold-a.png');
    const holdB = path.join(rootTmp, 'hold-b.png');
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-ss', (outDurSec - 1.4).toFixed(2), '-i', absClip, '-frames:v', '1', '-y', holdA,
    ]);
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-ss', (outDurSec - 0.15).toFixed(2), '-i', absClip, '-frames:v', '1', '-y', holdB,
    ]);
    // Check PSNR between the two hold frames via ffmpeg psnr filter (identical hold frames have very high PSNR / inf)
    const { stderr: psnrOut } = await execFileAsync('ffmpeg', [
      '-i', holdA, '-i', holdB, '-lavfi', 'psnr', '-f', 'null', '-',
    ]);
    const psnrMatch = psnrOut.match(/average:([0-9.]+|inf)/);
    assert.ok(psnrMatch, `expected PSNR output, got: ${psnrOut}`);
    assert.ok(
      psnrMatch[1] === 'inf' || Number(psnrMatch[1]) > 42,
      `hold frames should match closely, got PSNR=${psnrMatch[1]}`
    );

    // Check poster PNG dimensions match final clip frame
    const posterInfo = await ffprobeJson(absPoster);
    assert.equal(posterInfo.streams[0].width, 1280);
    assert.equal(posterInfo.streams[0].height, 816);

    // Check strip PNG dimensions <= 1600px wide
    const stripInfo = await ffprobeJson(absStrip);
    assert.ok(stripInfo.streams[0].width <= 1600, `strip width ${stripInfo.streams[0].width} > 1600`);
    assert.ok(stripInfo.streams[0].width >= 900);
    assert.ok(stripInfo.streams[0].height >= 300);

    // Performance check: should be fast (well under 12s even under load)
    assert.ok(elapsedMs < 12000, `makeClip took too long: ${elapsedMs}ms`);
  });

  it('renders warn and pass verdicts cleanly', async () => {
    const recDir = path.join(rootTmp, 'rec-verdicts');
    const outDir = path.join(rootTmp, 'out-verdicts');
    await fs.mkdir(recDir, { recursive: true });

    const warnRec = await recordTestWebm(browser, recDir, { waitMs: 500, scenario: 'raw-error' });
    const passRec = await recordTestWebm(browser, recDir, { waitMs: 500, scenario: 'polite-fail' });

    const warnRes = await makeClip({
      video: warnRec.videoPath,
      case: {
        id: 'checkout--api.paylane.test--garbage',
        journey: 'Checkout',
        host: 'api.paylane.test',
        fault: 'garbage',
        verdict: 'warn',
        headline: 'Raw JSON error shown to customer',
        events: [
          { t: 200, type: 'step', text: 'User presses Pay' },
          { t: warnRec.marks.cut, type: 'cut', text: 'api.paylane.test returns HTML instead of JSON' },
        ],
      },
      outDir,
      browser,
    });

    const passRes = await makeClip({
      video: passRec.videoPath,
      case: {
        id: 'checkout--api.paylane.test--down',
        journey: 'Checkout',
        host: 'api.paylane.test',
        fault: 'down',
        verdict: 'pass',
        completed: false,
        headline: 'Failed politely',
        events: [
          { t: 200, type: 'step', text: 'User presses Pay' },
          { t: passRec.marks.cut, type: 'cut', text: 'api.paylane.test refuses connections' },
        ],
      },
      outDir,
      browser,
    });

    for (const r of [warnRes, passRes]) {
      const info = await ffprobeJson(path.join(outDir, r.clip));
      assert.equal(info.streams[0].codec_name, 'h264');
      assert.equal(info.streams[0].pix_fmt, 'yuv420p');
      const stripInfo = await ffprobeJson(path.join(outDir, r.strip));
      assert.ok(stripInfo.streams[0].width <= 1600);
    }
  });

  it('handles zero-length webm and truncated webms gracefully', async () => {
    const recDir = path.join(rootTmp, 'rec-robust');
    const outDir = path.join(rootTmp, 'out-robust');
    await fs.mkdir(recDir, { recursive: true });

    // 1. Zero-length webm
    const zeroPath = path.join(recDir, 'zero.webm');
    await fs.writeFile(zeroPath, Buffer.alloc(0));

    const zeroRes = await makeClip({
      video: zeroPath,
      case: {
        id: 'zero-case',
        journey: 'Checkout',
        host: 'api.paylane.test',
        fault: 'down',
        status: 'crashed',
        verdict: 'fail',
        headline: 'App crashed before page painted',
        events: [],
      },
      outDir,
      browser,
    });

    const zeroInfo = await ffprobeJson(path.join(outDir, zeroRes.clip));
    assert.equal(zeroInfo.streams[0].codec_name, 'h264');
    assert.equal(zeroInfo.streams[0].pix_fmt, 'yuv420p');
    assert.equal(zeroInfo.streams[0].width % 2, 0);
    assert.equal(zeroInfo.streams[0].height % 2, 0);
    assert.ok(Number(zeroInfo.format.duration) >= 1.5);

    // 2. Truncated webm at 50% (partial valid frames) and at 120 bytes (broken header)
    const { videoPath } = await recordTestWebm(browser, recDir, {
      waitMs: 500,
      scenario: 'polite-fail',
    });
    const fullBuf = await fs.readFile(videoPath);

    const halfPath = path.join(recDir, 'half.webm');
    await fs.writeFile(halfPath, fullBuf.subarray(0, Math.floor(fullBuf.length * 0.5)));

    const stubPath = path.join(recDir, 'stub.webm');
    await fs.writeFile(stubPath, fullBuf.subarray(0, 120));

    const halfRes = await makeClip({
      video: halfPath,
      case: {
        id: 'half-trunc',
        journey: 'Checkout',
        host: 'api.paylane.test',
        fault: 'hang',
        verdict: 'fail',
        headline: 'Truncated recording recovered',
        events: [{ t: 200, type: 'cut', text: 'Host hangs' }],
      },
      outDir,
      browser,
    });
    const halfInfo = await ffprobeJson(path.join(outDir, halfRes.clip));
    assert.equal(halfInfo.streams[0].codec_name, 'h264');
    assert.equal(halfInfo.streams[0].pix_fmt, 'yuv420p');

    const stubRes = await makeClip({
      video: stubPath,
      case: {
        id: 'stub-trunc',
        journey: 'Checkout',
        host: 'api.paylane.test',
        fault: 'error',
        verdict: 'fail',
        headline: 'Corrupt recording fell back cleanly',
        events: [],
      },
      outDir,
      browser,
    });
    const stubInfo = await ffprobeJson(path.join(outDir, stubRes.clip));
    assert.equal(stubInfo.streams[0].codec_name, 'h264');
    assert.equal(stubInfo.streams[0].pix_fmt, 'yuv420p');
  });

  it('handles no events, events past end, untrusted HTML, and very long host/headline', async () => {
    const recDir = path.join(rootTmp, 'rec-edge');
    const outDir = path.join(rootTmp, 'out-edge');
    await fs.mkdir(recDir, { recursive: true });

    const { videoPath } = await recordTestWebm(browser, recDir, { scenario: 'short' });

    const longHost =
      'payments-gateway-east-us-prod-01.very-long-organization-subdomain-example-host-name.internal.service.test';
    const longHeadline =
      '<script>window.__xss=1</script> Customer was charged multiple times after the gateway dropped the response and the retry button stayed enabled for far too long with no error message shown to the shopper at all';

    const res = await makeClip({
      video: videoPath,
      case: {
        id: 'long-untrusted',
        journey: '<b>Checkout</b>',
        host: longHost,
        fault: 'ghost',
        verdict: 'fail',
        headline: longHeadline,
        events: [
          { t: 99999, type: 'finding', text: '<img src=x onerror=alert(1)> Past end event' },
        ],
      },
      outDir,
      browser,
    });

    const info = await ffprobeJson(path.join(outDir, res.clip));
    assert.equal(info.streams[0].codec_name, 'h264');
    assert.equal(info.streams[0].pix_fmt, 'yuv420p');
    assert.equal(info.streams[0].width, 1280);
    // A long headline wraps to two lines, so the bar grows (but stays bounded and even)
    const barH = info.streams[0].height - 720;
    assert.ok(barH > 96 && barH <= 200 && barH % 2 === 0, `bar height ${barH}`);
    assert.ok(Number(info.format.duration) < 8, 'events past end must not stretch video');

    // No events at all
    const noEvRes = await makeClip({
      video: videoPath,
      case: {
        id: 'no-events',
        journey: 'Browse',
        host: 'cdn.example.test',
        fault: 'slow',
        verdict: 'pass',
        headline: 'Page stayed usable',
        events: [],
      },
      outDir,
      browser,
    });
    const noEvInfo = await ffprobeJson(path.join(outDir, noEvRes.clip));
    assert.equal(noEvInfo.streams[0].codec_name, 'h264');
  });

  it('handles odd viewport dimensions by padding cleanly to even H.264 dimensions', async () => {
    const recDir = path.join(rootTmp, 'rec-odd');
    const outDir = path.join(rootTmp, 'out-odd');
    await fs.mkdir(recDir, { recursive: true });

    // Record real webm, then create a guaranteed odd-dimension VP8 webm (801x451) so we truly test odd inputs
    const { videoPath } = await recordTestWebm(browser, recDir, {
      width: 801,
      height: 451,
      scenario: 'short',
    });

    const oddWebm = path.join(recDir, 'odd-801x451.webm');
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-i', videoPath, '-vf', 'scale=801:451', '-c:v', 'libvpx', '-y', oddWebm,
    ]);
    const oddProbe = await ffprobeJson(oddWebm);
    assert.equal(oddProbe.streams[0].width, 801);
    assert.equal(oddProbe.streams[0].height, 451);

    const res = await makeClip({
      video: oddWebm,
      case: {
        id: 'odd-viewport',
        journey: 'Mobile Checkout',
        host: 'api.paylane.test',
        fault: 'limit',
        verdict: 'warn',
        headline: 'Rate limit notice cut off on narrow screen',
        events: [{ t: 300, type: 'cut', text: 'api.paylane.test returns 429' }],
      },
      outDir,
      browser,
    });

    const info = await ffprobeJson(path.join(outDir, res.clip));
    assert.equal(info.streams[0].codec_name, 'h264');
    assert.equal(info.streams[0].pix_fmt, 'yuv420p');
    assert.equal(info.streams[0].width, 802);
    const oddBar = info.streams[0].height - 452;
    assert.ok(oddBar >= 96 && oddBar <= 200, `bar height ${oddBar}`);
    assert.equal(info.streams[0].width % 2, 0);
    assert.equal(info.streams[0].height % 2, 0);
  });

  it('throws a clear error when ffmpeg is missing', async () => {
    const outDir = path.join(rootTmp, 'out-missing');
    await assert.rejects(
      () =>
        makeClip({
          video: path.join(rootTmp, 'nope.webm'),
          case: { id: 'missing-bin', verdict: 'pass' },
          outDir,
          browser,
          ffmpegPath: '/nonexistent/deadfresh-ffmpeg-missing',
        }),
      (err) => {
        assert.equal(err.code, 'FFMPEG_NOT_FOUND');
        assert.match(err.message, /not found/i);
        return true;
      }
    );
  });

  it('supports parallel makeClip calls sharing one browser and outDir without temp leaks', async () => {
    const recDir = path.join(rootTmp, 'rec-parallel');
    const outDir = path.join(rootTmp, 'out-parallel');
    await fs.mkdir(recDir, { recursive: true });

    const { videoPath } = await recordTestWebm(browser, recDir, { scenario: 'short' });

    const beforeTmpEntries = (await fs.readdir(os.tmpdir())).filter((n) =>
      n.startsWith('deadfresh-clip-')
    );

    const results = await Promise.all([
      makeClip({
        video: videoPath,
        case: { id: 'par-1', journey: 'Checkout', host: 'a.test', fault: 'down', verdict: 'fail', headline: 'Fail A', events: [] },
        outDir,
        browser,
      }),
      makeClip({
        video: videoPath,
        case: { id: 'par-2', journey: 'Checkout', host: 'b.test', fault: 'error', verdict: 'warn', headline: 'Warn B', events: [] },
        outDir,
        browser,
      }),
      makeClip({
        video: videoPath,
        case: { id: 'par-3', journey: 'Checkout', host: 'c.test', fault: 'slow', verdict: 'pass', headline: 'Pass C', events: [] },
        outDir,
        browser,
      }),
    ]);

    assert.equal(results.length, 3);
    for (const r of results) {
      const info = await ffprobeJson(path.join(outDir, r.clip));
      assert.equal(info.streams[0].codec_name, 'h264');
      assert.equal(info.streams[0].pix_fmt, 'yuv420p');
      const stripStat = await fs.stat(path.join(outDir, r.strip));
      assert.ok(stripStat.size > 0);
    }

    const afterTmpEntries = (await fs.readdir(os.tmpdir())).filter((n) =>
      n.startsWith('deadfresh-clip-')
    );
    assert.equal(
      afterTmpEntries.length,
      beforeTmpEntries.length,
      'all temporary directories must be cleaned up'
    );
  });
});
