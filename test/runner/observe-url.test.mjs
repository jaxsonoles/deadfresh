// The page address is saved in report.json and report.html, which CI uploads: no query string, no fragment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observePage } from '../../src/runner/observe.mjs';

const URL_WITH_TOKENS = 'http://127.0.0.1:4100/auth/callback?code=fake-code#access_token=fake-token';
const page = (evaluate) => ({ url: () => URL_WITH_TOKENS, isClosed: () => false, evaluate });

test('a saved page address carries no query string or fragment', async () => {
  const seen = { url: URL_WITH_TOKENS, title: 'Signed in', text: 'Hello', controls: 1, busy: [], messages: [], painted: true };
  const st = await observePage(page(async () => seen), { gapMs: 1 });
  assert.equal(st.url, 'http://127.0.0.1:4100/auth/callback');
  assert.equal(st.text, 'Hello');

  const stuck = await observePage(page(async () => { throw new Error('page is stuck'); }), { gapMs: 1 });
  assert.equal(stuck.url, 'http://127.0.0.1:4100/auth/callback');
});
