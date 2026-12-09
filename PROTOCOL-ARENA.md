# PROTOCOL-ARENA

## Arena surface map

| Surface | Where it runs | Model selection | Authentication and scope |
| --- | --- | --- | --- |
| Arena API (official), `arena-api` | `https://api.arena.ai/v1` | Authenticated `GET /v1/models`; `coding-router-preview` delegates model selection; direct models retain exact API IDs | Workspace API key; workspace, client and balance restrictions apply; no website CAPTCHA |
| Direct Chat web bridge, `arena` | `https://arena.ai` | Web catalogue `text`/`vision`/`document` entries with safe text output | Website session and separate browser verification; no native tool calls |
| Code Arena web experience | [Code Arena overview](https://arena.ai/blog/code-arena) | Web evaluation and rankings are not permission to call an API model | Not a route in the plugin; use the official API catalogue for coding from Magpie |
| Website Agent Mode | [Arena Agent](https://arena.ai/agent) | Arena chooses its orchestrator; the Agent Index describes participants, not API model IDs | Browser workflow with Arena's sandbox and connectors; not a route in the plugin |

This map follows [Arena API docs](https://platform.arena.ai/docs/api), the
[official coding setup](https://platform.arena.ai/docs/opencode) and the
[Agent Mode help](https://help.arena.ai/articles/5432423882-how-to-use-agent-mode).
The official adapter supports OpenAI Chat Completions JSON and SSE without
rewriting successful payloads or retrying paid POSTs. It never falls back
to the web bridge. The plugin maps `401` to key problems, `402` to funding,
`403` to workspace/client/model access and `429` to rate limits, preserving
safe trace IDs and `Retry-After`. See [official errors](https://platform.arena.ai/docs/errors).
Other official API endpoints such as Responses and Anthropic Messages are
not exposed by this Magpie adapter.

## Legacy Direct Chat web protocol

Everything below describes the separate arena.ai website bridge, not the
official API.

> **Status: private web API, single account.** Arena's terms allow one account
> per user; the plugin refuses a second and warns when one shows up in the same
> host. Nothing below is published by the vendor. Claims are pinned by
> `test/arena.test.mjs` and `test/integration.test.mjs`.

| | |
| --- | --- |
| Transport | HTTP/1.1 + a Vercel AI data stream (`text/event-stream`) |
| Host | `arena.ai` (overridable via `apiBase`) |
| Auth | signed session cookie, refreshed through Supabase |
| Thread model | **Server-side** — a `conversationId`, unlike Infinall |
| Protocol version | unversioned; the stream dialect is the contract |
| Last verified | 2026-12-05 |

---

## 1. Session material

The credential is the `arena-auth-prod-v1` cookie, which holds a chunked,
base64 session. The plugin accepts:

| Input | Notes |
| --- | --- |
| `arena-auth-prod-v1=…` | the raw cookie, chunked as `.0`, `.1`, `.2` for long sessions |
| cookie-export JSON | `[{ "name": "arena-auth-prod-v1", … }]` |
| `email:password` | signs in and mints a session instead |

The decoded session is `{ access_token, refresh_token, expires_at }`. The
embedded JWT's `iss` claim names the Supabase host used for refresh, so no host
is hard-coded.

## 2. Email sign-in

```
POST /nextjs-api/sign-in/email
Content-Type: application/json
{ "email": …, "password": … }
```

Returns `Set-Cookie: arena-auth-prod-v1…`. A Cloudflare HTML challenge is
detected and reported as such, because the fix is human (open a browser), not
retryable.

## 3. Refresh

Two paths, most reliable first:

```
POST {supabase-iss}/token?grant_type=refresh_token
apikey: <anon key>
Authorization: Bearer <anon key>
{ "refresh_token": … }
```

The anon key is discovered from the site's public config
(`/nextjs-api/…` bundles) and cached per account; `supabaseAnonKey` overrides it.
The Supabase host is a different origin from `apiBase`, so this single call goes
through a plain `fetch` rather than the same-origin-guarded transport.

**Fallback:** `GET /` with the current cookie, taking the rotated
`Set-Cookie`. Cloudflare may challenge a bare fetch, which is why it is second.

**Rotation.** The grant returns a new `refresh_token` on every call and the old
one stops working. It is cached in memory and written to the vault, keyed by the
pasted token (the cookie in `auth.json` is rewritten on every refresh, so it is
not a stable key).

## 4. Model catalogue

```
GET /nextjs-api/model-catalog
```

The reference Bridge fetches this endpoint with a plain GET. This plugin
sends the account session so model discovery reflects that account's view.
The documented payload is a top-level JSON **array of sections**, not a
flat model list:

```json
[
  { "arena": "text", "models": [{ "id": "…", "publicName": "…", "rank": 2, "userSelectable": true, "capabilities": { "outputCapabilities": { "text": true } } }], "complete": true },
  { "arena": "vision", "models": [ … ], "complete": true },
  { "arena": "search", "models": [ … ], "complete": true }
]
```

A section's `arena` is the leaderboard section (`text`, `vision`,
`document`, `code`, `text-to-image`, `search`, `text-to-video`, …). The
plugin flattens only the **chat sections** (`text`/`vision`/`document`);
models that appear only in image/search/video/webdev sections are
specialists, not chat models, and stay out. Incomplete sections
(`complete: false`) are skipped, not fatal. Models appearing in several
sections are deduped by UUID (first occurrence wins). Entries carry a
UUID `id`, a display `name`, and `capabilities`. The plugin:

- accepts **UUID ids**, **display names** and **publicNames** as `model` values,
- excludes image/video/search specialists from chat (section membership
  for the wire shape; the chat-rank sentinel for the flat merged form),
- reports `tool_call: false` (see §7) and **`attachment: false`** even when the
  catalogue advertises image input, because there is no upload path (§8),
- rejects entries that explicitly disable text output,
- resolves `arena-direct` to the first chat-capable model at request time,
  preferring the account's catalogue over the fallback.

Mode membership is kept separately. `arena-mode-models` reports models
from complete, explicit Coding or Agent sections if the upstream response
contains them. Names, model families, and neighbouring leaderboards such
as `webdev` are not used to infer membership. `arenaModelScope` can filter
Direct Chat to the overlap with an explicit section. A mode-only entry
is not eligible for the text endpoint: this bridge does not implement
Arena's native Coding or Agent workflow.

The fallback lists 19 models (`arena-direct` plus the 18 chat-arena
models from the Bridge's saved catalogue, snapshot 2026-12-02); the live
catalogue refreshes it. Chat requests resolve fallback models by id,
display name or publicName even when the live catalogue is empty, so the
fallback is usable, not just listed. The list is cached per account for
15 minutes and refreshed on demand. A failed refresh preserves the last
good list. `refresh-models` forces an immediate check.

The sectioned shape is verified from the Bridge's catalogue reader and
its test (`lmarena-bridge` `src/main.py::_refresh_public_model_catalog`,
`tests/test_public_model_catalog.py`) and its saved catalogue
(`models.json`, 2026-12-02) — not from a live fetch, which this VM
cannot reach (Cloudflare). The live catalogue body shape has never been
seen with a real token from this plugin; the parser is defensive (unknown
arenas are skipped, incomplete sections are skipped, failures fall back).

## 5. Chat

```
POST /nextjs-api/stream/create-evaluation          (new conversation)
POST /nextjs-api/stream/post-to-evaluation/{id}    (follow-up)
Content-Type: text/plain;charset=UTF-8
```

The body is JSON despite the `text/plain` content type:

| Field | Value |
| --- | --- |
| `id` | conversation UUID (uuid7) |
| `mode` | `"direct-battle"` — **new conversations only** |
| `modelAId` | the resolved model UUID |
| `userMessageId` / `modelAMessageId` | fresh uuid7 each |
| `userMessage.content` | folded prompt (new) or just the new turn (follow-up) |
| `userMessage.experimental_attachments` | always `[]` |
| `modality` | `"text"` |
| `recaptchaV3Token` | required for live Arena; supplied by the user for a single attempt |

## 6. The stream dialect

Lines are one of:

| Prefix | Meaning | Plugin mapping |
| --- | --- | --- |
| `a0:` | a text delta (JSON string) | `content` |
| `ag:` | a reasoning delta | `reasoning_content` |
| `a3:` | upstream error | error frame, stream still closes cleanly |
| `ad:{"finishReason":…}` | finished | `finish_reason` |
| `data: …` | SSE wrapper, stripped before the above | — |

Some deployments proxy an OpenAI-style JSON chunk instead; those are accepted
too. Output ends with `finish_reason` and `data: [DONE]`.

**Quota refusals** can arrive inside a 200 the same way as Infinall; the lane
classifies before committing headers and returns a real 429. See
`src/core/quota.mjs`.

## 7. Tools

**Not supported.** `tool_call` is `false` on every model. Arena's direct-chat
stream has no client-tool channel, and faking one through the text convention
would interleave with the `a0`/`ag` dialect in a way that cannot be verified.
A `role: "tool"` turn is folded into the prompt as `[Tool result]: …` so a
transcript containing one does not break the request.

## 8. Attachments

**Not supported.** `experimental_attachments` is always `[]` and there is no
upload call. `attachment: false` is reported for every model regardless of what
the catalogue claims, and a file/image part in a request is counted and logged
as dropped.

## 9. Usage

No usage endpoint (`usagePath` is empty). `usage` reports
`{ plan, windows: [] }`. Arena rate-limits conversation *creation* hard
(`Retry-After` around 20 minutes when hammered), which is why the plugin creates
a conversation only when the hash chain does not match (§10) and forwards the
upstream 429 untouched.

## 10. Thread reuse — the one stateful part

Because Arena has a real server-side conversation, the plugin must decide
"continue or create". It hashes the transcript:

```
h0 = H(model, m0)
hn = H(h(n-1), m n)     // role + JSON content of each message
```

A stored conversation is reused only when the incoming chain extends it by **at
most one assistant reply and one new user turn**, and the last message is new.
Anything else starts a fresh conversation:

- a **branch** (an earlier turn was edited) changes an old hash → no match;
- a **model switch** changes `h0` → no match;
- **another account's turn** in between makes the history two turns longer than
  this thread ever produced → no match. This is the reference project's issue
  #16: without the bound, the account would resume its old thread and silently
  drop the turn the other account answered.

Conversations expire after 24 h; the store is capped and LRU-evicted.

## 11. Error mapping

| Upstream | To magpie | Notes |
| --- | --- | --- |
| Cloudflare HTML challenge | 502 with guidance | needs a human in a browser |
| 429 on creation | 429 | `Retry-After` forwarded untouched |
| quota notice inside a 200 | 429 + `retry-after` | §6 |
| missing reCAPTCHA | 428 with guidance | no chat POST; the skip flag is for local fixtures only |
| chat 401 or 403 | 401 or 403 with guidance | do not replay a denied chat with the same token |

`arena-chat-readiness` can check the live model catalogue and whether a
user-supplied token is staged for one attempt without sending a chat or
consuming that token. `arena-open-browser` is a manual handoff to the
official site. Neither action solves a challenge or transfers verification
back to the bridge.

## 12. What would break this

- A server-issued `conversationId` on creation that differs from the `id` sent.
- `a0:`/`ag:` changing prefix or becoming JSON objects.
- reCAPTCHA moving from a body field to a header.
- A native tool-call channel appearing (would make §7 wrong, in a good way).

Each fails as a visible 4xx/5xx with the upstream status, not silent corruption.
