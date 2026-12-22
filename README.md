<img src="assets/icon.svg" width="64" height="64" alt="">

# DeadTest

See your app the day someone else gets hacked.

DeadTest starts your web app behind a proxy, walks a real user journey, then repeats it with one outside
service broken at a time: down, hanging, erroring, sending nonsense, or doing the work and losing the reply.
It films each one, and code checks look for what hurts users: double charges, charges without an order,
endless spinners, lost carts, blank pages, false confirmations.

It sits in your coding session. Your agent gets the tools over MCP, you get a live panel beside the chat,
and CI gets a command that fails only on new problems.

## Set up

Needs Node 22.21+, ffmpeg and Chromium.

```sh
git clone https://github.com/jaxsonoles/deadtest && cd deadtest
npm install && npx playwright install chromium
claude mcp add --scope user deadtest -- node /absolute/path/to/deadtest/bin/deadtest.mjs mcp
```

For Codex, Cursor, Antigravity and others use `templates/mcp.json`. Then, in any project, ask your agent:

> Use deadtest to set up this project, then show me what users see when each provider goes down.

## By hand

```sh
alias deadtest="node /absolute/path/to/deadtest/bin/deadtest.mjs"
deadtest init       # drafts deadtest.config.mjs
deadtest discover   # one normal run: which outside hosts does this journey touch?
deadtest run        # break each one, film it
deadtest panel      # http://127.0.0.1:4747
deadtest show <caseId>    # findings, timeline, fix prompt
deadtest accept <caseId>  # a failure you choose to live with
deadtest ci         # exit 1 on failures not yet accepted
```

Try it on the demo shop: `npm run demo` (careless version), `npm run demo:hardened` (same shop, done right).

## What you must know

- **It presses Pay twice on purpose.** Writes to real outside hosts are blocked unless you list the host in
  `allowWrites` (test accounts only) or point it at a sandbox or stand-in with `upstreams`.
- The app must use the proxy settings it is given. Node 22.21+, Python httpx/requests and curl do. Raw TCP
  (Postgres, SMTP) is neither broken nor guarded; on Linux you get a warning listing those connections.
- Hosts on localhost are left alone. To break a local service, give the app a made-up hostname and map it with `upstreams`.
- The check for "did the page tell the customer?" reads English. A polite message in another language shows as a warning.
- Web apps only. Native iOS and Android are not covered.

Example: `demo/` (shop). Internals: `docs/ARCHITECTURE.md`. Sample clips: `docs/recordings/`.

## Licence

[MIT](LICENSE).
