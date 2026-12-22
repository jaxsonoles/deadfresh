// Public API. See docs/ARCHITECTURE.md.
export { defineConfig, loadConfig } from './config.mjs';

/** Walk the normal journeys once and list the outside hosts. See src/runner/index.mjs. */
export async function discover(options) {
  const runner = await import('./runner/index.mjs');
  return runner.discover(options);
}

/** Baseline, then one case per journey x host x fault. See src/runner/index.mjs. */
export async function rehearse(options) {
  const runner = await import('./runner/index.mjs');
  return runner.rehearse(options);
}
