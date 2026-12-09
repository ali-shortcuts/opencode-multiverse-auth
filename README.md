# opencode-multiverse-auth

An [OpenCode](https://opencode.ai) / **magpie** provider plugin that connects
your own Infinall and Arena web accounts, plus documented APIs from Arena,
AskAI.free, Google Gemini, G4F and OpenRouter, to CLI coding agents — Claude
Code, Codex, Gemini CLI, OpenCode, pi and friends.

```
Claude Code / Codex / OpenCode / pi …
│  Anthropic · Responses · Chat · Gemini
▼
magpie gateway (127.0.0.1:3425)
│  OpenAI Chat Completions (stream / non-stream)
▼
opencode-multiverse-auth ── translate · session lifecycle · tool bridge
│                            ┌──────────────────────────────┐
├────────────────────────────┤ Infinall lane  (multi-acct)  │
│  POST /auth/refresh  (refresh_token cookie → Bearer access token)
│  POST /chat/api/chat (multipart) → {run_id}
│  GET  /chat/api/runs/{id}/events (SSE) → OpenAI chunks
│                            ┌──────────────────────────────┐
└────────────────────────────┤ Arena lane    (single-acct)  │
   POST /nextjs-api/sign-in/email  (email + password → session cookie)
   POST /nextjs-api/stream/create-evaluation | post-to-evaluation/{id}
   Vercel AI data stream (a0 / ag / ad) → OpenAI chunks
```

The two web bridges above translate the web apps’ protocols. For Arena
coding in Magpie, prefer the separate **Arena API (official)** provider;
it speaks OpenAI Chat Completions directly and does not use a website
session or reCAPTCHA.

See the [integration status report](docs/integration-status.md) for the
status of every requested service, implementation limits, security decisions
and the current local verification state.

> **Disclaimer** — an engineering research plugin for personal use and
> protocol interoperability with accounts you own. The two web protocols
> are not published APIs and can change at any time. Not affiliated with or
> endorsed by Infinall or Arena/LMArena. Make sure your use complies with
> the terms that apply to your account.

## Install

### 1. Requirements

- **magpie** (the OpenCode plugin host), running in Bun.
- One credential per provider (see sign-in below).
- Node ≥ 20 only if you want to run the tests; the plugin itself is pure
  ESM with zero third-party dependencies.

### 2. Install the plugin

```bash
magpie plugin add opencode-multiverse-auth   # when the version is on npm
```

If the version is not on npm, download its `opencode-multiverse-auth-*.tgz`
from [GitHub Releases](https://github.com/ali-shortcuts/opencode-multiverse-auth/releases),
extract it, and run `magpie plugin add /absolute/path/to/package` (the
folder containing `package.json`). In hosts that surface provider actions,
run **Check provider health and installed version** (`provider-health`)
after reloading to see which build is actually running.

To check the install before signing in, `examples/smoke.mjs` loads both
plugins with no account and no network and prints the provider, models,
sign-in methods and actions each one registers. `examples/plugin-options.json`
is a starting point for `magpie plugin options`, and
`examples/options.test.json` lists every option the code reads.

### 3. Entry points

The package carries two faces, the same split the reference plugin
(`httpdone/magpie-aws-quick`) uses:

| File | Loaded by | Exports |
| --- | --- | --- |
| `opencode.mjs` | OpenCode 1.x and magpie (`main`) | all provider plugins only |
| `opencode2.mjs` | OpenCode 2.x (`exports["."]`) | default `{ id, setup }` |
| `index.mjs` | tests and tooling | all provider plugins plus `_internal` |

OpenCode 1.x refuses a package whose exports include anything but plugins,
so `_internal` never appears on `opencode.mjs`. OpenCode 2.x looks only for a
default `{id, setup}`, so without `opencode2.mjs` it would load the package
and register nothing.

On 2.x, sign-in methods, the provider, its model list and per-request
base URL/key/headers/fetch carry over. magpie-only surfaces — usage,
check-in, tools, events, provider actions, and the `chat.headers` /
`chat.params` hooks — stay on 1.x, because 2.x's SDK hook has no session to
carry them.

### Host compatibility

| Feature | Magpie / OpenCode 1.x | OpenCode 2.x |
| --- | --- | --- |
| API key and supported browser sign-in; model catalogue; chat streaming | Yes | Yes |
| Native Arena API tools and Infinall's validated tool response over Chat Completions | Yes | Yes, when the SDK request includes tools |
| `chat.headers` session and agent hints | Host-dependent | Not exposed by the SDK hook; explicit client headers or transcript fallback |
| Provider actions, context usage meter, check-in, and Magpie events | Hosts that expose those hooks | No supported hook; not emulated |

### Protocol reference dates

| Surface | Documented reference date | Evidence |
| --- | --- | --- |
| Infinall web | 2026-12-08 | Protocol notes and local fixtures; not a new authenticated live verification |
| Arena Direct Chat web | 2026-12-05 | Protocol notes and local fixtures; prefer the official API for Magpie |

Scheduled CI emits a review reminder after 14 days. The numbers are
reference dates, not proof that a provider remains compatible today.

## Sign-in

### Arena API (official) — recommended for Magpie

1. Create a key privately on the [Arena platform Keys page](https://platform.arena.ai/dashboard/keys).
2. Select **Arena API (official)** (`arena-api`) in Magpie and use its API
   key sign-in field. Do not paste your website password, browser cookie,
   or the API key into a chat. The existing **Arena** (`arena`) entry is
   the legacy web bridge and is not interchangeable with this provider.
3. Use `provider-health` to check model access without running a paid chat.
   Select `coding-router-preview` (Arena Coding Router) if the workspace
   lists it, or choose another model ID from the authenticated API list.
   Only then run a short prompt if you want to test end to end.

This route uses [Arena's documented API](https://platform.arena.ai/docs/api).
Your workspace must allow this API client and the selected model; responses
can consume credits. It does not run Arena's website Agent Mode. See the
[mode map and error guide](PROTOCOL-ARENA.md#arena-surface-map).

### AskAI.free API

Select **AskAI.free API** (`askai`) and enter an API key issued from the
AskAI account page. API keys require an eligible paid Pro or Max account,
verified email and a cleared first payment; the free trial alone does not
include API access. The plugin calls only the documented `askai.free/v1`
origin and loads the live plan-available models from `GET /models`.

AskAI does not support upstream streaming. The plugin sends a non-streaming
request and, when the CLI asks for SSE, buffers the completed answer before
emitting compatible events. Tool calls are rejected because the API docs do
not list them. Rate limits are 60 requests per minute and 2,000 per hour per
key. See [PROTOCOL-ASKAI.md](PROTOCOL-ASKAI.md) and the [official API guide](https://askai.free/api).

### Google Gemini API, including eligible Gemma models

Select **Google Gemini API** (`google-gemini`) and enter a key created in
[Google AI Studio](https://aistudio.google.com/apikey). The plugin uses
Google's documented OpenAI-compatible endpoint and fetches the model list
for that key. Gemma models appear only if Google's live API catalogue exposes
them to the account and region. This connects to Google, not to the
GemmaAI.online website. See [PROTOCOL-GOOGLE-GEMINI.md](PROTOCOL-GOOGLE-GEMINI.md)
and [Google's compatibility guide](https://ai.google.dev/gemini-api/docs/openai).

### G4F

The plugin already includes documented G4F public lanes and the key-based
G4F `/v1` lane. Public provider availability can change and the G4F service
terms restrict use; do not rely on an anonymous lane for production or send
sensitive data to third-party providers. The self-hosted GPT4Free API is
available as a configurable OpenAI-compatible route. See
[PROTOCOL-G4F.md](PROTOCOL-G4F.md).

### Websites without a documented API

T3 Chat and GemmaAI.online do not expose a supported chat API in the reviewed
public documentation. Duck.ai's terms prohibit automated querying, so its
plugin entry is browser-only and returns `BROWSER_ONLY` for chat requests.
Infinall and Arena web bridges are legacy experimental connectors with
private protocols; prefer their official API routes where available. AWS
Quick's third-party Magpie extension relies on an unpublished protocol and
is not copied into this plugin. No connector extracts browser cookies or
bypasses CAPTCHA, MFA, anti-bot checks or service rate limits.

### Duck.ai — browser-only provider, no sign-in

Use the **Open Duck.ai in browser (no sign-in)** provider action
(`duckai-browser`) or open [duck.ai](https://duck.ai/) directly. The action
opens a fixed URL and sends no prompts, project data or credentials. It
does not require an Infinall or Arena sign-in. Duck.ai's free web chat is
account-free, but its [terms](https://duckduckgo.com/duckai/privacy-terms)
disallow automated querying. The plugin exposes a browser-only Duck.ai provider
entry with model hints for discovery, but chat requests fail closed with
`BROWSER_ONLY`; no Duck.ai request or anti-bot challenge is sent by the plugin.

### Web bridge sign-in

Two modes, one flow. When you click **Sign in**, the plugin offers both;
**browser sign-in is the default**, manual paste is the fallback.

- **Mode A — Browser sign-in (default):** the plugin starts a loopback
  capture server on `127.0.0.1` with a random port and a single-use state,
  opens your system browser to the provider's own login page, and you log
  in normally. The plugin then receives the credential through the local
  loopback — no copy-paste. There is **no browser automation, no scraping,
  and no CAPTCHA solving**: the plugin never drives your browser, it only
  waits for the credential you choose to hand it.
- **Mode B — Manual paste (fallback):** the existing form that accepts a
  bare cookie value, a full `Cookie:` header, or a `credential.json`
  export. It also works non-interactively from an environment variable or
  a file (`MAGPIE_MULTIVERSE_<PROVIDER>_CREDENTIAL` / `..._CREDENTIAL_FILE`)
  for headless and CI use.

**The honest limit:** if the session cookie is `httpOnly`, browser
JavaScript cannot read it — and the plugin does not pretend otherwise.
So Mode A tries, in order: a sanctioned OAuth/PKCE flow if the provider
offers one, then a browser-readable token endpoint if the provider has
one, and finally routes you to manual paste with a precise explanation.
What each provider can actually do:

| Provider | Browser sign-in | Why |
| --- | --- | --- |
| Infinall | Yes — via a bookmarklet | The site's own client mints an access token at `POST /auth/refresh`, readable from a page on `app.infinall.ai`; the bookmarklet posts it to the loopback. The `refresh_token` cookie itself is httpOnly and is never read. |
| Arena | No — manual paste / email login only | The session lives in the httpOnly `arena-auth-prod-v1` cookie and there is no browser-readable mint endpoint, so nothing can be captured. The plugin says so and offers paste instead. |

A challenge page (Cloudflare, a login wall, a consent screen) always
**fails closed**: the attempt stops, nothing is retried with the
credential, and the error tells you to use manual paste. Neither lane is
an official API — both are private web endpoints that can change without
notice, and a broken sign-in is reported without ever pasting a
credential (see [Reporting a protocol break](#reporting-a-protocol-break)).

### Infinall (multi-account)

1. Sign in once at **app.infinall.ai** with your email in the browser.
2. Copy the `refresh_token` cookie (DevTools → Application → Cookies, or a
   `credential.json` export).
3. At `magpie login`, paste any of these into the plugin's field:
   - the bare cookie value
   - a whole `Cookie:` header containing `refresh_token=…`
   - a `credential.json` payload (including `{"cookies":{"refresh_token":…}}`
     and cookie-export arrays)

Or pick **Sign in in your browser**: log in at `app.infinall.ai` in the
tab that opens, then run the "Capture Infinall token" bookmarklet from the
helper page. The captured credential is a short-lived access token
(~15 minutes); the plugin keeps it fresh by re-minting while your browser
session lasts. The `refresh_token` cookie itself is httpOnly and is never
read by the page — if the capture does not work, paste the cookie instead.

The plugin exchanges the refresh cookie for a short-lived Bearer access
token at `POST /api/v1/auth/refresh`, keeps it fresh automatically, and
tracks the **rotated** refresh cookie in memory. If an account ever stops
working after a restart (the site rotated the cookie), run the
**refresh-session** action or re-paste the cookie.

Multiple Infinall accounts work side by side; each gets its own token state.

### Arena / LMArena (single account)

Browser sign-in is **not available** for Arena: the session lives in the
httpOnly `arena-auth-prod-v1` cookie and there is no browser-readable
endpoint that mints a token, so the plugin cannot receive a credential
from your browser. Pick one of the two manual ways at `magpie login` — the
plugin says this plainly instead of pretending a capture will arrive:

- **Email login** — paste `email:password` (one line) into the plugin's
  field. The plugin performs the site's own
  `POST /nextjs-api/sign-in/email`, captures the session cookie (including
  the chunked `arena-auth-prod-v1.0/.1` format) and re-signs in silently
  whenever the session expires. If your network is behind a Cloudflare
  challenge at sign-in time, the plugin tells you to fall back to the
  cookie method.
- **Cookie paste** — sign in at **arena.ai** once, copy the
  `arena-auth-prod-v1` cookie and paste it in any format: the raw
  `base64-…` value, a whole Cookie header with `.0`/`.1` chunks, or a JSON
  cookie export. Chunked cookies are joined automatically and re-split for
  the wire exactly the way @supabase/ssr chunks them.

Session refresh happens automatically, in this order:

1. **Supabase grant** — the embedded `refresh_token` is exchanged at the
   project's own auth endpoint. Provide the public `supabaseAnonKey`
   option, or let the plugin discover it once from the site's own HTML.
2. **Site rotation** — a `GET /` with the current cookies picks up a fresh
   `Set-Cookie`.
3. **Re-sign-in** — email accounts simply log in again.

#### reCAPTCHA v3 (Arena)

Arena verifies each chat submission. Listing models does not require a
chat verification token, but `Test models` submits chats and can require a
fresh token for each request. The bridge cannot solve reCAPTCHA or turn a
successful sign-in into chat verification.

Both providers also expose **Check provider health and installed version**
(`provider-health`). It reports the version and runtime, whether a
credential is configured, and whether the model list is current, cached,
or unavailable. It does not send a chat, test a model, or consume an Arena
token. An available catalogue does not prove that chat will work.

Use **Check Arena readiness without sending a chat**
(`arena-chat-readiness`) before `Test models`. It refreshes the catalogue
and reports browser verification separately, without consuming a token or
sending a prompt. **Open Arena to verify or test in the browser**
(`arena-open-browser`) opens the official site. This is a manual handoff,
not a transfer of browser verification to the plugin.

If your host passes action payloads, `set-recaptcha-token` accepts a fresh
browser token (as `{ "token": "…" }`) for one attempt. If the action does
not accept input, the `recaptchaToken` plugin option is a one-attempt
fallback for an already available token. Do not store real tokens in a
shared configuration. If verification is not available or Arena rejects
the request, test directly in your signed-in Arena browser. The plugin
returns `428` when it has no fresh token, without running the model.

## Chat behaviour

- **Streaming, unbuffered** — Infinall's `text` events and Arena's
  `a0`/`ag` frames re-emit as OpenAI `content` / `reasoning_content` chunks
  the moment they arrive; the turn ends on the site's own finish rule.
- **Infinall keeps one sidebar chat per session.** Different host session
  IDs get different chats, even on the same Infinall account. If the host
  supplies an agent name, chats are scoped to the session and agent pair.
  The pair keeps its chat across model switches, history compaction, retries, and
  restarts when the host provides the same ID. OpenCode 1.x / Magpie pass
  it via the chat header hook; bridge clients can explicitly send
  `X-Multiverse-Conversation-Id` (or forward `X-OpenCode-Session`). Without
  a session ID, the plugin reuses a chat only for an unambiguous extension
  of its recent transcript. It opens a separate chat when unsure rather
  than combining agents. OpenCode 2.x's SDK hook does not expose a session
  ID, so requests without either header use this fallback.
- **Infinall protects retried tool turns when the client opts in.** A
  client can reuse `X-Multiverse-Tool-Turn-Key` on retries of the same
  tool-enabled turn. The bridge rejects duplicate submissions in the same
  session while the original is running or after it issues tool calls. It
  does not replay the tool response. This is local, time-limited protection,
  not an exactly-once execution guarantee in Magpie.
- **Arena keeps history server-side** — conversations are reused when the
  incoming messages are a strict append of what was already sent
  (hash-chain match, longest prefix wins); otherwise a fresh conversation
  is created with the system prompt and older turns folded into one prompt
  under a character budget. Edited or branched history can never silently
  continue the wrong thread.
- **Tool calls are a text convention** — client tools are announced in the
  prompt; the model replies with a fenced
  `{"status":"need_tool","calls":[…]}` JSON block that the bridge parses
  back into standard `tool_calls`, validating names against the declared
  tools. Reliability depends on the model honouring the convention.
- **Sampling params** — `temperature` / `max_tokens` do not exist in either
  web protocol and are ignored.

## Models

The model list is discovered for the signed-in account, not limited to the
bundled snapshot. The same discovery is used by the host model picker and
by OpenAI-compatible clients calling `GET /models` through the plugin's
fetch bridge. Requests share one refresh per account. On failure the plugin
keeps the last usable list (or the bundled fallback on a cold start).

| Provider | Upstream catalogue | Chat model selection | Bundled fallback |
| --- | --- | --- | --- |
| Infinall | `GET /api/v1/chat/api/models` | Unlocked chat models. Use exact IDs or display names; IDs retain their original casing. An unknown ID is passed to Infinall for its own access check. | 7 chat IDs |
| Arena | `GET /nextjs-api/model-catalog` | Selectable text-output models in the `text`, `vision`, and `document` chat sections, deduplicated by ID. Use UUIDs, display names, or public names. `arena-direct` picks the first eligible live model, or the first bundled model if no live list is available. | 18 chat IDs plus `arena-direct` |

Successful lists are refreshed on the next model-list lookup after the cache lifetime
(10 minutes for Infinall, 15 minutes for Arena; configurable with
`modelsTtlMs`). Failed refreshes are retried on a later lookup after a
10-second cooldown. Hosts that expose provider actions can use
**Refresh the model catalogue** (`refresh-models`) to retry immediately.

For Arena, **List Arena Coding and Agent models** (`arena-mode-models`)
reports explicit sections from the live catalogue, including whether a
model is also available in Direct Chat. Set `arenaModelScope` to `"coding"`
or `"agent"` to filter the model picker to that section’s Direct Chat
models. A missing section yields no matches, not a guessed list. Models
exclusive to a native mode are listed in the report but must be used on
Arena's website: the bridge only implements Direct Chat, not Arena’s
native coding or agent protocol.

### Model recommendations

The `recommend-models` action ranks up to five eligible models from the
current account catalogue. It does not send test prompts, switch models,
or fall back to a different provider. If the live catalogue is unavailable,
it does not recommend from the bundled or stale list.

Hosts that accept an action payload can pass `{"profile":"coding"}`,
`{"profile":"long-context","minContext":64000}`, or `{"profile":"fast"}`.
Without a payload, the `general` profile preserves catalogue order.
`coding` requires bridge tool support; `tools: true` adds that requirement
in any profile. `minContext` uses the limit declared by the adapter (which
may be a default), not a measured upstream limit. Arena's Direct Chat
bridge does not support tool calls and does not qualify for `coding`.

Set `modelTiming: true` to let the `fast` profile use the time until a
successful plain streaming response becomes available. It needs at least
three recent observations per model, weights newer samples more heavily,
and keeps timing aggregates in memory per account only. It does not record
prompts, outputs, or tool arguments. This measures response setup time,
not time to first token, successful stream completion, or model quality.
Without fresh samples, the action explicitly reports catalogue order.

A model appearing in the catalogue does not guarantee that the site lets
this account run it. Locked/hidden models, quota and sign-in challenges
still follow the sites' rules. Image, video, search-only Arena models and
attachment uploads are not wired into this text-chat bridge. The parsers
and routing are tested with recorded/sanitized contracts and simulated
responses, not a live run of every model.

Slow models are waited for, not cut off: an Infinall chat gets 10 minutes
for the first byte and stays alive as long as chunks keep arriving (the
idle watchdog only fires after 2 minutes with no chunk at all). See
`timeoutMs` / `idleTimeoutMs` in Options.

### Attachments

Neither lane accepts file or image input: Infinall posts multipart text fields
only, and Arena sends `experimental_attachments` as an empty array. Both
report `attachment: false` so no host offers a control whose data would be
discarded. If a client sends an image or file part anyway, the request still
goes through and the plugin logs how many parts were dropped.

## Options

```bash
magpie plugin options infinall '{ "debug": true }'
magpie plugin options arena '{ "supabaseAnonKey": "…", "recaptchaToken": "…" }'
```

| Option (both) | Default | Meaning |
| --- | --- | --- |
| `apiBase` | lane default | override the upstream origin (HTTPS only, loopback exempt) |
| `debug` | `false` | verbose logging (always redacted) |
| `timeoutMs` | `600000` / `180000` | chat request header timeout (Infinall / Arena) |
| `idleTimeoutMs` | `120000` | abort a stream only after this long with no chunk at all; `0` disables it (slow-but-alive streams reset the clock on every chunk) |
| `maxRetries` | `1` | network-level retries only; HTTP statuses reach magpie untouched |
| `vault` | `true` | keep rotated refresh tokens across restarts (see below) |
| `vaultPath` | per-user data dir | where that store lives; also `MAGPIE_MULTIVERSE_VAULT` |

| Option (Infinall) | Default | Meaning |
| --- | --- | --- |
| `browserUA` | Chrome 140 | the UA the web client sends |
| `webSearch` | `false` | pass the site's `web_search` flag through |
| `timeZone` | host zone | the `time_zone` chat field |

| Option (Arena) | Default | Meaning |
| --- | --- | --- |
| `supabaseAnonKey` | discovered | public anon key for the refresh grant |
| `arenaModelScope` | `"chat"` | `"coding"` or `"agent"` shows only models explicitly listed in that section and also available in Direct Chat |
| `recaptchaToken` | — | user-supplied reCAPTCHA v3 token for one attempt |
| `allowMissingRecaptcha` | `false` | only for loopback and `.test` fixtures; not accepted for live Arena |
| `historyFoldBudget` | `24000` | chars budget when folding a fresh conversation |
| `cfClearance` / `cfBm` / `cfuvid` / `provisionalUserId` | — | Cloudflare cookies to send alongside the session |

## Security & credentials

- The bridge fetch serves **one origin only**: a chat request aimed at any
  other origin is refused with a structured error — no open proxy.
- Every outbound request passes the same-origin guard, HTTPS enforcement
  (loopback exempt) and a manual redirect policy: same-origin only, at most
  3 hops, no HTTPS-to-HTTP downgrade, loop detection, and no credential
  header ever forwarded to another origin.
- Cookies never travel on magpie-facing requests; they live per account in
  the plugin's process state.
- Log lines run through `redact()` — refresh cookies, `base64-…` sessions,
  JWTs and bearer headers all come out as `head…redacted`.
- magpie already owns 429/5xx semantics; the plugin never retries those and
  forwards `Retry-After` untouched.

### Rotated refresh tokens

Both lanes rotate their refresh token: Infinall on `/auth/refresh`, Supabase
on the grant. The new token invalidates the old one immediately. `auth.json`
keeps whatever you pasted, so after a restart the plugin would present a dead
token and ask you to sign in again for no reason.

The rotated value is kept in a small store, keyed by a hash of the pasted
credential (never the credential itself):

| | |
| --- | --- |
| Unix | `~/.config/opencode-multiverse-auth/rotated.json` |
| macOS | `~/Library/Application Support/opencode-multiverse-auth/rotated.json` |
| Windows | `%APPDATA%\opencode-multiverse-auth\rotated.json` |

It is `0600` in a `0700` directory, written atomically (temp file then
rename), capped at 64 accounts, and never written to a log. A corrupt or
unwritable store degrades to "sign in again" rather than breaking a chat.

Opt out with `vault: false` if you would rather re-paste a cookie after a
restart than keep a second copy of it on disk.

## Testing (no account needed)

```bash
bun install        # dev only; the plugin has no runtime dependencies
bun test           # 671 tests across 53 files
```

### Trying it without an account

`examples/fake-lane/server.mjs` speaks both lanes' real wire shapes — the
multipart chat plus SSE on Infinall, the `a0:`/`ad:` dialect on Arena — with
switchable faults, so a turn can be driven end to end with no cookie:

```bash
node examples/fake-lane/server.mjs &
magpie plugin options infinall '{ "apiBase": "http://127.0.0.1:8790/api/v1" }'
# then sign in with the literal key: refresh_token=fake

curl 'http://127.0.0.1:8790/__mode?m=rate-limited'   # 429 with Retry-After
curl 'http://127.0.0.1:8790/__mode?m=quota-200'      # a refusal inside a 200
curl 'http://127.0.0.1:8790/__mode?m=cut'            # the stream dies mid-reply
```

`test/fake-lane.test.mjs` drives the real plugins against it. The first run
found four defects that no unit test had reached, including a dropped
`Retry-After` and Arena models that could not be selected by the name the
site shows.

Parse-check every source file without running any of it:

```bash
for f in $(git ls-files '*.mjs'); do node --check "$f"; done
```

Do not use `bun --check` as a syntax gate: it is a *type-check-before-run*
flag, so it still executes the entry point. CI (`.github/workflows/ci.yml`)
runs the suite on three operating systems against both Bun `latest` and
`canary`.

The suite runs both lanes end-to-end against loopback HTTP servers that
speak the real site protocols (refresh → multipart → SSE for Infinall,
sign-in → catalogue → create/post evaluation for Arena), plus the unit
matrix for every credential paste format, stream dialect, tool-convention
round-trip and security guard.

For a manual smoke test with the real magpie CLI, run the standalone fake
lanes and point the plugin at them:

```bash
bun test/harness/run-bridge.mjs &          # Infinall on :8787, Arena on :8788
magpie plugin options infinall '{ "apiBase": "http://127.0.0.1:8787/api/v1" }'
magpie plugin options arena    '{ "apiBase": "http://127.0.0.1:8788", "allowMissingRecaptcha": true }'
magpie plugin login infinall               # paste any string as the refresh token
magpie plugin login arena                  # paste any string, or "you@example.com:pw"
magpie provider test infinall
magpie provider test arena
```

### Quota refusals that arrive as HTTP 200

A site can answer `200 OK`, stream a normal-looking turn, and put "you have
reached your daily message limit" in the text. magpie trusts the status, so it
would record a healthy account and hand the agent a refusal as if it were the
model's answer.

The plugin reads far enough into a turn to tell a canned notice from prose
(160 characters, or the end of the stream, whichever comes first) **before it
commits any response headers**. A refusal becomes a real `429` with
`retry-after` and an ISO `reset_at`, so magpie rests the account and moves on;
the refusal is never emitted as assistant content. A genuine reply starts
streaming at that same moment, so real answers are not buffered to the end.

Detection is conservative on purpose — a long answer that merely discusses
limits is passed through untouched.

### Cancellation

Cancelling a request now stops the upstream work, not just the local read. The
caller's `AbortSignal` is forwarded to every lane call, so stopping a response
stops the site generating instead of burning quota on an answer nobody sees.

### Self-test

```
magpie plugin action infinall self-test
```

Offline checks of the installation (entry-point shapes, `package.json` wiring,
zero dependencies, parser fixtures, build identity) rather than the service.
A failure there means the package is wired wrong — a different problem from a
lane being down, and otherwise very hard to tell apart from a chat log.

### Doctor

A safe pre-flight check, runnable without an account and without a credential:

```bash
npx opencode-multiverse-auth doctor            # human-readable
npx opencode-multiverse-auth doctor --json     # machine-readable report
npx opencode-multiverse-auth doctor --vault    # the vault path + permissions
npx opencode-multiverse-auth doctor --auth     # also probe the auth endpoint
```

It checks that the package and runtime versions agree, that the 1.x/2.x
entry points load, that the vault is `0600`, that both upstreams resolve
and answer over TLS, and that the stream parsers agree with their samples.
It never prints, reads or rotates a credential, and it never sends one —
`--auth` only reports whether the auth endpoint demands one. Paths that
contain your username are masked unless `--verbose` is given. Exit code 0
when every check passes, 1 when any check fails.

### Diagnostics (opt-in)

Structured diagnostics are **disabled by default**. Pass
`diagnostics: true` to the plugin (or your own sink) and it records only
provider, operation, a random request id, status class, duration, retry
count, cache hit/miss, breaker state, stream completion and contract name.
Prompts, answers, tool arguments, credentials, emails, query strings and
file paths are dropped by the allowlist and can never reach the sink.

### What is verified

| Feature | Infinall | Arena |
| --- | --- | --- |
| Attachments | no (`attachment: false`) — parts are counted and dropped, never lost silently | no (`attachment: false`) |
| Reasoning | no reasoning channel in the stream | `ag:` reasoning deltas are parsed and forwarded |
| Citations | no citation channel | `ac:` citations parsed, capped at 64 per turn |
| Tool calls | text bridge, max 16 calls/turn, 64 KiB of arguments per call, `tool_choice` none/auto/required/named | text bridge (simulation), same limits |
| Images | no image input or output | image/media payloads (`a2:`/`ak:`) are parsed; oversized payloads (> 256 KiB) are ignored |

Anything not in this table is not verified — do not assume it works. Both
lanes are private web APIs, not official ones: they can break without
notice, and "last verified" is only ever updated by a maintainer run
against the live service, never by a fixture test.

### Reporting a protocol break

If a lane stops working after a site change, open an issue with the
*protocol break* template: the doctor output, the name of the failing
contract (the test suite names it), and the redacted error. Never paste a
credential, a cookie, a session value, or a raw upstream response —
describe the shape that changed instead. See [CONTRIBUTING.md](CONTRIBUTING.md)
and [SECURITY.md](SECURITY.md).

## Known limitations

- **Arena rate limits chat creation hard** — a real `Retry-After` of about
  20 minutes when hammered; keep request bursts small and let magpie fail
  over.
- **Arena tool calls stay a simulation** (see above), and only text
  modality is sent (`modality: "text"`).
- **Browser sign-in is available for Infinall only** — Arena's session
  cookie is httpOnly and there is no browser-readable mint endpoint, so
  Arena signs in by paste or email login. The plugin says so and routes
  you to paste instead of pretending a capture will arrive.
- **No file or image upload** — neither lane has an upload path, so both
  report `attachment: false`. Sending one anyway logs how many parts were
  dropped instead of losing them silently.
- **Usage is a context reading, not a quota** — neither service has a usage
  endpoint. Every turn the Infinall stream reports
  `{"type":"context","used":N}`; that number is now kept per account and
  reported by `auth.usage` as "Context window" (and "Context peak" for the
  largest turn seen). It is a real measurement of how much of the model's
  window a turn consumed, not a percentage of a plan's allowance, so it never
  claims to know when your quota resets.
- **Protocols move** — both lanes are private web APIs. A shape change used
  to produce empty replies with no error; the Infinall parser now accepts the
  common delta shapes (`text`, `delta`, `chunk`, `token`, `content`, a bare
  JSON string) so a change degrades instead of emptying the answer.
- **Cross-account context is dropped, not replayed** — if account A is rested
  and B answers a turn, A opens a fresh thread when it comes back rather than
  silently skipping what B said. The earlier alternative was worse: A would
  continue a conversation that never saw B's reply. Replaying B's turn into
  A's thread is possible but only with an explicit transcript injection, which
  is not built.

## License

MIT.
