import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '../panel/ui');

/**
 * Serialize a value as JSON safe for embedding directly inside an HTML <script> tag.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so embedded data can never break out of
 * a script block or fail parsing in older JS/HTML consumers.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeJsonForHtml(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const SAFE_REL_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * Read the time map written beside a case clip (`clips/<id>.map.json`), or null.
 * Only plain relative paths inside runDir are read; symlinks out of runDir are refused.
 * @param {string} runDir
 * @param {unknown} clipRel
 * @returns {Promise<object | null>}
 */
export async function readClipMap(runDir, clipRel) {
  if (typeof clipRel !== 'string' || !SAFE_REL_RE.test(clipRel) || clipRel.split('/').includes('..')) return null;
  const rel = clipRel.replace(/\.mp4$/i, '') + '.map.json';
  try {
    const root = await fsp.realpath(runDir);
    const real = await fsp.realpath(path.join(root, rel));
    if (!real.startsWith(root + path.sep)) return null;
    const map = JSON.parse(await fsp.readFile(real, 'utf8'));
    if (!map || !Array.isArray(map.segments)) return null;
    return map;
  } catch {
    return null;
  }
}

/**
 * Return a copy of the run where each case with a clip also carries `clipMap` (see readClipMap),
 * so the UI can seek the sped-up clip by recording time. The run on disk is not changed.
 * @param {object} run
 * @param {string} runDir
 */
export async function withClipMaps(run, runDir) {
  if (!run || !Array.isArray(run.cases)) return run;
  const cases = await Promise.all(run.cases.map(async (c) => {
    if (!c || !c.clip) return c;
    const clipMap = await readClipMap(runDir, c.clip);
    return clipMap ? { ...c, clipMap } : c;
  }));
  return { ...run, cases };
}

/**
 * Build a self-contained static HTML report string for a Run object.
 * @param {object} run
 * @returns {Promise<string>}
 */
export async function buildReportHtml(run) {
  const [htmlTemplate, css, js] = await Promise.all([
    fsp.readFile(path.join(UI_DIR, 'index.html'), 'utf8'),
    fsp.readFile(path.join(UI_DIR, 'style.css'), 'utf8'),
    fsp.readFile(path.join(UI_DIR, 'app.js'), 'utf8'),
  ]);

  const safeCss = css.replace(/<\/style/gi, '<\\/style');
  const safeJs = js.replace(/<\/script/gi, '<\\/script');
  const safeJson = escapeJsonForHtml(run);

  const styleLinkRe = /<link\s+rel="stylesheet"\s+href="\/style\.css"\s*\/?>/i;
  const scriptTagRe = /<script\s+src="\/app\.js"\s+defer\s*><\/script>/i;

  if (!styleLinkRe.test(htmlTemplate) || !scriptTagRe.test(htmlTemplate)) {
    throw new Error('Panel UI index.html is missing expected style or script tags');
  }

  let output = htmlTemplate.replace(styleLinkRe, () => `<style>\n${safeCss}\n  </style>`);
  output = output.replace(
    scriptTagRe,
    () => `<script id="deadfresh-report" type="application/json">${safeJson}</script>\n  <script>\n${safeJs}\n  </script>`,
  );

  return output;
}

/**
 * Generate `<runDir>/report.html` beside the clips from `<runDir>/report.json`.
 * Works when opened directly from `file://` or as a CI artifact.
 * @param {string} runDir
 * @returns {Promise<string>} Absolute path to the generated report.html
 */
export async function writeReportHtml(runDir) {
  const resolvedDir = path.resolve(runDir);
  const reportJsonPath = path.join(resolvedDir, 'report.json');
  const raw = await fsp.readFile(reportJsonPath, 'utf8');
  const run = await withClipMaps(JSON.parse(raw), resolvedDir);

  const html = await buildReportHtml(run);
  const outPath = path.join(resolvedDir, 'report.html');
  const tmpPath = path.join(resolvedDir, `.report.html.tmp.${process.pid}.${Date.now()}`);

  await fsp.writeFile(tmpPath, html, 'utf8');
  await fsp.rename(tmpPath, outPath);
  return outPath;
}
