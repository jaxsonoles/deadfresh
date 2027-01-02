# DeadTest architecture and module contracts

DeadTest starts a web app behind an outbound proxy, walks a scripted user journey once
to learn which outside hosts it touches, then replays the journey with one host broken
at a time. Code checks look for what hurts users (double writes, stuck spinners, lost
carts, false confirmations). Every case leaves a short annotated clip.

It is used from a coding session: an MCP server gives the session's agent the tools, a
local panel shows the human the same runs live, and a CLI runs it in CI. All three
share state **only through files on disk** under `.deadtest/`.

Plain Node >= 22.21 ESM JavaScript (`.mjs`), JSDoc types, no build step. Runtime deps:
`playwright`, `@modelcontextprotocol/sdk`, `zod`, `node-forge`. Nothing else. ffmpeg is an
external binary. Tests use `node:test` + `node:assert/strict`.

```
bin/deadtest.mjs            thin entry -> src/cli.mjs
src/index.mjs               re-exports: defineConfig, loadConfig, discover, rehearse
src/cli.mjs  src/mcp.mjs  src/config.mjs  src/known.mjs  src/init.mjs
src/proxy/{index,ca,faults,env,leaks}.mjs
src/runner/{index,app,journey,observe,checks,roles,cursor}.mjs
src/clips/index.mjs
src/report/{index,junit}.mjs
src/panel/server.mjs  src/panel/ui/{index.html,app.js,style.css}
demo/                       Greenfork Co-op demo app (fragile + hardened) and fake providers
test/<module>/*.test.mjs
```

## Config (`deadtest.config.mjs`)

```js
export default {
  name: 'Greenfork Co-op',
  start: 'node server.mjs',            // omit to test an already running `url` (browser-side hosts only)
  url: 'http://127.0.0.1:{port}',      // {port} = free port, also passed to `start` as PORT and {port}
  port: undefined,                     // fixed port instead of a free one (forces workers: 1); must not be taken
  ready: '/',                          // path polled until it answers < 500
  readyTimeout: 30000,
  cwd: '.', env: {},                   // cwd relative to the config file; {port} also replaced in env values
  setup: undefined,                    // shell command run in cwd before every app start (reset a database, ...)
  standIns: { start: 'node fakes.mjs', ready: 'http://127.0.0.1:4010/healthz' }, // optional, alive for the whole run
  upstreams: { 'api.paylane.test': 'http://127.0.0.1:4010' }, // reroute a host to a sandbox or stand-in
  allowWrites: ['api.stripe.com'],     // real hosts that may receive POST/PUT/PATCH/DELETE. See "Write guard"
  hosts: { only: [], ignore: [], roles: { 'api.paylane.test': 'payments' } }, // glob '*.x.com' allowed
  faults: ['down','hang','error','garbage','ghost'],  // default list; also 'slow', 'limit'
  cutAt: 'start',                      // or a step name: the host breaks when that step begins
  patience: 8000,                      // ms a user waits on one step
  workers: 1,                          // >1 runs cases in parallel, each with its own app + proxy
  idempotencyHeaders: ['idempotency-key','x-idempotency-key'],
  viewport: { width: 1280, height: 720 },
  journeys: [{
    name: 'Checkout',
    async run({ page, step, keep, baseUrl }) {
      await step('Open the shop', async () => { await page.goto('/'); await page.getByText('Carrots').waitFor(); });
      keep('cart', async () => page.getByTestId('cart-count').innerText()); // must survive a failure + reload
      await step('Pay', async () => { await page.getByRole('button', { name: 'Pay' }).click();
                                      await page.getByText('Order confirmed').waitFor(); },
                 { retry: true });      // an impatient user presses this again once
    },
  }],
  async check({ page, traffic, baseline, fault, host, completed, fail, warn }) {}, // optional app-specific check
}
```

`loadConfig(path?) -> Promise<Config>` finds `deadtest.config.mjs` upward from cwd, applies
defaults, validates with zod (human-readable errors naming the field), adds
`configPath`, `rootDir` (config dir), absolute `cwd`, `outDir` (`<rootDir>/.deadtest`).

## Faults

| id | what the host does | app-visible |
|---|---|---|
| `down` | refuses / resets the connection | ECONNRESET / ERR_CONNECTION |
| `hang` | accepts, never answers | nothing, until the app's own timeout |
| `error` | `503` with a small JSON body `{"error":"service_unavailable"}` | fast 503 |
| `garbage` | `200 application/json` whose body is an HTML maintenance page | JSON parse failure |
| `ghost` | request **is delivered upstream and succeeds**, then the connection is dropped | did it go through? |
| `slow` | real answer after `slowMs` (6000) | delay |
| `limit` | `429` with `retry-after: 30` | fast 429 |

`src/proxy/faults.mjs` exports `FAULTS` = `{ [id]: { id, label, blurb } }` with plain-language
label/blurb, used by every UI. Labels: Down, Hangs, Errors, Nonsense, Lost reply, Slow, Rate limited.

## Proxy (`src/proxy/index.mjs`)

`createProxy({ ca, upstreams, allowWrites, idempotencyHeaders, onRequest }) -> Promise<Proxy>`
- two listeners on 127.0.0.1 free ports, so traffic is attributed: `proxy.serverUrl` (the app's
  own process) and `proxy.browserUrl` (the page).
- plain HTTP forward proxying and HTTPS via CONNECT with MITM (leaf certs signed by our CA, SNI, cached).
  HTTP/1.1 is enough. WebSocket upgrade passes through. If the client rejects our certificate the failure is recorded as an entry with `note: 'tls-rejected'`.
- loopback destinations (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`) pass through untouched and unrecorded.
- `upstreams[host]` reroutes to that base URL, keeping the original Host header in `x-forwarded-host`.
- `proxy.setFault(host, faultId, { slowMs } = {})`, `proxy.clearFault(host)`.
- faults apply to both listeners. Setting a fault also destroys open keep-alive sockets to that host.
  For `down`, a CONNECT is refused by destroying the socket.
- **Write guard**: a POST/PUT/PATCH/DELETE to a host neither in `upstreams` nor matched by `allowWrites`
  is not forwarded. Answer `403 {"error":"deadtest_write_blocked"}`, entry gets `blocked: true`.
  DeadTest deliberately provokes double submits, so it must never do so against an account nobody vouched for.
  With `ghost` the guard still applies, and so it does for a write that asks for an Upgrade.
  Limits: messages inside a WebSocket are not inspected, and traffic that ignores the proxy settings (raw TCP databases, SMTP)
  is neither guarded nor broken. `run.leaks` lists such connections (Linux only).
- every request yields one `TrafficEntry` through `onRequest` at start and again on completion (same object):
  `{ id, t, source:'server'|'browser', method, host, path, status, faulted:fault|null, delivered:boolean, blocked:boolean, key:string|null, bodyHash:string|null, durationMs, note }`
  - `t` = `Date.now()`. `path` has no query string, and segments that look like tokens (a long run of letters and digits
    mixed, e.g. Telegram's `bot<token>` or a Slack webhook secret) are stored as `:secret-<6 hex>`, the same mark for the same
    value, so repeats still match. Words, numbers and slugs stay. `delivered` = upstream answered with < 400 (even if we then dropped the reply).
  - `key` = short hash of the idempotency header, or of a top-level JSON body field `idempotency_key` / `idempotencyKey`. `bodyHash` = short sha256.
  - **Never store or log headers, bodies, query strings or tokens.**
- `proxy.close()` destroys everything, including hung sockets.

`ca.mjs`: `ensureCA(dir) -> Promise<{ certPath, bundlePath, cert, key }>` creates once, reuses; key file mode 0600.
`bundlePath` = system roots + ours, for tools that replace rather than extend.
`env.mjs`: `proxyEnv(proxyUrl, ca) -> env` HTTP(S)_PROXY both cases, NO_PROXY loopback, `NODE_USE_ENV_PROXY=1`,
`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `DEADTEST=1`.
`leaks.mjs`: `findLeaks(rootPid, proxyPorts) -> Promise<[{pid, command, remote}]>` Linux only (`/proc`): walks the process
tree's sockets for established non-loopback TCP connections, i.e. the app bypassed the proxy. `[]` on other OSes.

## Runner (`src/runner/index.mjs`)

`discover({ config, onEvent, signal }) -> Promise<Run>` runs only the normal journeys.
`rehearse({ config, only:{hosts,faults,journeys,cases}, onEvent, signal, runId }) -> Promise<Run>`
= standIns up -> a normal run per journey (**baseline**) -> one case per journey x host x fault -> Run.
If a baseline fails or a write was blocked during it, stop with `run.status='baseline-failed'` and a
`run.problem` sentence saying what to do; do not run cases.
With `only.cases`, the journeys and faults come from the case ids (a case found with `--fault slow` can be re-checked
without `slow` in `config.faults`). If any requested id yields no case (journey gone, host no longer contacted), the run
also ends `baseline-failed` with a `run.problem` naming the id, and nothing is tested.

Each case: new proxy, `setup`, fresh app process (own process group, killed with all children; if something already
listens where `ready` points, the app is not started and the case fails saying to stop that server or use `{port}`),
fresh browser context with `recordVideo`, journey, observe, checks, clip. Server env = process.env + proxyEnv(serverUrl) + config.env.
Browser launched with `proxy: { server: browserUrl }` and `ignoreHTTPSErrors`.
A host first used in step N is only faulted from `cutAt`. Cases where the broken host was never contacted: `reached:false`,
verdict `pass` unless the app crashed or `config.check` reported something.

The run writes `.deadtest/runs/<runId>/report.json` atomically (tmp + rename) after every change worth showing, and
`.deadtest/latest` (text: runId). `runId` = `YYYYMMDD-HHmmss`. Paths inside a report are relative to the run directory.

```
Run  { id, name, status:'discovering'|'running'|'done'|'baseline-failed'|'cancelled', problem, startedAt, finishedAt,
       configPath, hosts:[Host], faults:[id], journeys:[name], baseline:{[journey]:Case}, cases:[Case],
       leaks:[], totals:{fail,warn,pass,pending,crashed} }     // crashed = cases DeadTest could not run; never a clean result
Host { host, role, sources:['server','browser'], requests, writes, firstStep }
Case { id:'checkout--api.paylane.test--ghost', journey, host, role, fault, cutAt, status:'pending'|'running'|'done'|'crashed',
       verdict:'fail'|'warn'|'pass'|null, reached, completed, headline, findings:[Finding], steps:[Step], traffic:[TrafficEntry],
       events:[{t,type,text}], kept:{[name]:{before,after}}, finalText, startedAt, durationMs,
       clip:'clips/<id>.mp4', poster:'posters/<id>.png', strip:'strips/<id>.png', fixPrompt }
Step { name, status:'ok'|'ok-on-retry'|'failed'|'skipped', attempts, startedAt, endedAt, error }
Finding { check, severity:'fail'|'warn', title, detail, t }
```
In a Case, every `t`/`startedAt`/`endedAt` in steps, traffic, events and findings is **ms since the video began**;
only Case.startedAt and Run times are ISO strings.
Event types: `step`, `cut` ("api.paylane.test stops answering"), `retry` ("User presses Pay again"), `step-failed`, `reload`, `finding`, `end`.

### What the runner hands to the checks

```
Observation { completed, steps:[Step], traffic:[TrafficEntry], host, fault, reached, cutT:number|null,
  atFailure:PageState|null, afterReload:PageState|null, final:PageState, kept:{[name]:{before,after}},
  appExited:boolean, appAnswers:boolean, custom:[{severity,title,detail}] }
PageState { t, url, title, text, controls:number, busy:[string], messages:[string] }
```
`url` has no query string or fragment. `text` = visible text, whitespace collapsed, max 8000 chars. `controls` = number of visible links, buttons, inputs, images.
`busy` = short labels of visible busy indicators. `messages` = text of visible alert/status/error/notice elements.
`final` = the last state seen before any reload. `appAnswers` is false only when nothing accepts connections at the
`ready` address any more; a slow reply or an error page while the host is broken still counts as answering. The baseline Case also stores its `observation`, plus `seen`: the page text at the end of every step, so the checks know which words are new.

`checks.mjs` exports `evaluate(observation, baselineCase, { role, label }) -> Finding[]`, `verdictOf(findings)`,
`headlineOf(findings, observation) -> string`, `fixPromptOf(case, { configPath }) -> string`.
`roles.mjs` exports `guessRole(host)` and `ROLES` (a plain label per role: "payments company", "email company", "map", ...).

### Checks (`checks.mjs`, pure)

| check | fires when | severity |
|---|---|---|
| `duplicate-write` | delivered writes to one method+host+path exceed the baseline count, and the extra ones do not share an idempotency key | fail; email: warn; analytics: never |
| `orphan-write` | a write was delivered to any payments/orders host but the journey never completed, and a reload does not show it completed | fail ("Charged, but no order") |
| `false-success` | journey completed, baseline delivered writes to the broken host, this run delivered none, and no new message told the user | fail; email: warn; analytics: never |
| `stuck-spinner` | a visible busy indicator is still there when patience ran out | fail |
| `silent-dead-end` | a step failed, no spinner, and no new error message is visible compared with the baseline | fail |
| `blank-page` | page has (almost) no visible text or controls where baseline had some | fail |
| `raw-error` | visible text has `undefined`, `NaN`, `[object Object]`, `Unexpected token`, `ECONNRE`, a stack trace, "Internal Server Error", `$NaN`... not in the baseline | warn |
| `lost-state` | a `keep` value was non-empty before the failure and is empty/zero/changed after a reload, and the journey did not complete | fail |
| `app-crashed` | the app process exited, or nothing accepts connections at its `ready` address any more | fail |
| `custom` | config.check called fail()/warn() | as called, also when the broken host was never contacted |

A step that failed but told the user in words, kept their state and wrote nothing twice is a **pass**: "Failed politely".
`headline` is one plain sentence about the user, e.g. "Customer is charged twice". `fixPrompt` is a ready-to-paste instruction for a
coding agent: what was broken, what the user saw, evidence, what good looks like, and the command that re-checks this one case
(`--case <id>`, plus `--cut-at '<step>'` when the case was not cut at the start, shell-quoted).

`roles.mjs`: `guessRole(host) -> 'payments'|'email'|'maps'|'analytics'|'auth'|'orders'|'cdn'|'ai'|'other'` from a table of well-known domains and host keywords.

## Clips (`src/clips/index.mjs`)

`makeClip({ video, case, outDir, browser, ffmpegPath, ffprobePath }) -> Promise<{clip, poster, strip}>` turns the raw Playwright webm into
an H.264 mp4 (yuv420p, faststart): a caption bar above the page (host, fault label, live caption from `events`, real elapsed clock,
verdict at the end), idle waits over 2 s sped up with a visible "4x" badge, ends with a ~1.8 s hold on the verdict.
Target <= 20 s. `poster` = the final frame. `strip` = contact sheet PNG of 4-6 keyframes with time + caption,
at most 1600 px wide, made for an agent to look at. Caption images are rendered with the passed Playwright browser, not drawtext.

`clips/<id>.map.json` maps recording time to clip time, because waits are sped up; the panel uses it to seek.
`ffmpegPaths(env)` (from `probe.mjs`): `FFMPEG_PATH` or `ffmpeg`; `FFPROBE_PATH`, else `ffprobe` beside `FFMPEG_PATH`, else `ffprobe`.
The runner passes both to `makeClip`, and preflight checks both.

## Report

`src/report/index.mjs`: `writeReportHtml(runDir)` writes `report.html` beside the clips, the panel UI with the run inlined, works from `file://`.
`junit.mjs`: `toJUnit(run, known) -> xml`.
`src/known.mjs`: `deadtest.known.json` (committed) lists accepted failures `{ "version":1, "accepted": { "<caseId>": ["duplicate-write"] } }`.
`diffKnown(run, known) -> { newFailures, accepted, fixed }`.

## Panel (`src/panel/server.mjs`)

`startPanel({ outDir, configPath, port=4747, host='127.0.0.1' }) -> Promise<{ url, close }>`.
`GET /` UI; `GET /api/runs`; `GET /api/runs/:id`; `GET /api/stream` (SSE; polls report.json mtimes, sends `run` events with the whole Run);
`GET /runs/:id/*` files with Range support and no path traversal; `POST /api/rehearse {hosts?,faults?,cases?,journeys?,cutAt?}` spawns the CLI
(one at a time: a second request while one is starting or running gets 409; the UI's per-case re-check sends the case's `cutAt`);
`POST /api/stop`. POSTs require a same-origin `Origin` header and JSON content type, and Host must be loopback.
Stop (panel and `deadtest_stop`) sends SIGTERM and lets the CLI stop the app, stand-ins and browser itself: they run in process
groups of their own, which no signal to the CLI's group reaches. Only after 45 s does a second SIGTERM make the CLI quit at once
(its exit hook kills the groups it started), then SIGKILL. Stop returns as soon as the CLI exits.

## CLI

`deadtest init | discover | run | ci | panel | mcp | accept <caseId> | show <caseId>`; common flags `--config`, `--host`, `--fault`, `--case`, `--journey`,
`--cut-at`, `--workers`, `--json`, `--panel`. Exit codes: 0 clean, 1 failing cases (`ci`: only *new* ones), 2 could not run.
Every summary (CLI, `deadtest_status`, `deadtest_findings`, panel, report) counts cases DeadTest could not run ("could not be tested")
and never calls a run with any of them clean.

## MCP (`src/mcp.mjs`, stdio, stdout carries protocol only)

`deadtest_setup` (inspect project, return a draft config + how to write a journey), `deadtest_discover`, `deadtest_rehearse` (starts in background,
returns runId + panel URL; with `cases` and no `cutAt` it re-checks at the step those cases were found with), `deadtest_status` (waits up to `waitSeconds`), `deadtest_findings`, `deadtest_case` (findings, timeline, fix prompt and the
strip as an **image**, so the session's agent judges what the user saw), `deadtest_panel` (start panel, return URL), `deadtest_accept`, `deadtest_stop`.
