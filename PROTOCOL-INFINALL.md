# PROTOCOL-INFINALL

Everything this plugin knows about app.infinall.ai's chat wire protocol, in one
place, so a breaking change can be diagnosed from a diff instead of a bug hunt.

> **Status: private web API.** Infinall publishes no developer documentation for
> this surface. Everything below was established from observed behaviour of the
> web client and is pinned by tests in `test/infinall.test.mjs` and
> `test/conformance.test.mjs`. When a field below is wrong, the lane fails
> loudly (a 502 with the upstream status and a redacted body) rather than
> guessing.

| | |
| --- | --- |
| Transport | HTTP/1.1 + Server-Sent Events (no WebSocket) |
| Host | `api.infinall.ai` (overridable via `apiBase`) |
| Auth | `refresh_token` cookie exchanged for a Bearer access token |
| Thread model | **Stateless answering, threaded UI** — the client sends the whole transcript on every request; the site records one sidebar chat per `conversation_id` (see §6b) |
| Protocol version | unversioned; identified by shape, not a header |
| Last verified | 2026-12-08 |

---

## 1. Sign-in and session

There is no OAuth, no PKCE, no client registration. The credential is the
`refresh_token` cookie a signed-in browser holds.

**Accepted paste formats** (all normalise to the raw token):

| Input | Example |
| --- | --- |
| bare token | `eyJhbGciOi…` |
| cookie header | `refresh_token=eyJ…; Path=/; HttpOnly` |
| cookie-JSON export | `[{ "name": "refresh_token", "value": "eyJ…" }]` |
| credential.json | `{ "cookies": [{ "name": "refresh_token", … }] }` |

A bare JWT (`a.b.c`) is treated as a **direct access token** instead, and is
used as-is until it expires.

## 2. Token exchange

```
POST /auth/refresh
Cookie: refresh_token=<token>
Accept: application/json
```

**Response**

```json
{ "data": { "accessToken": "<jwt>" } }
```

`accessToken` is required; its `exp` claim drives expiry (900 s fallback).

**Rotation.** The endpoint returns `Set-Cookie: refresh_token=<new>` on every
call, and the old value stops working immediately. The new value is:

- cached in memory for the process (`account.state.refreshToken`),
- written to the vault keyed by a hash of the **pasted** credential, so a
  restart does not present a dead token (see README, "Rotated refresh tokens").

**Failure.** A non-2xx throws with the upstream status; 401/403 become 401 to
magpie so the account is treated as needing re-authentication rather than
retried.

## 3. Chat — step one

```
POST /chat/api/chat
Authorization: Bearer <accessToken>
Content-Type: multipart/form-data
```

The body is `FormData`, not JSON. Fields:

| Field | Value |
| --- | --- |
| `message` | the newest user turn, rendered as text |
| `conversation_id` | `conversation-<random>` — the thread identity the site records: one sidebar chat per distinct id. The lane reuses the active thread's id across follow-ups (§6b); a fresh id is minted only for a genuinely new conversation or as the single replacement of a dead one. |
| `model` | requested model id (verbatim; the site routes it) |
| `history` | JSON array of the earlier turns |
| `doc_ids` | `"[]"` (attachments are not supported) |
| `user_seq` | index of the newest turn |
| `brand_id` | `""` |
| `web_search` | `"true"` / `"false"` (option `webSearch`) |
| `title` | first 60 runes of the first user turn |
| `time_zone` | IANA zone (option `timeZone`, else host) |

**Response**

```json
{ "run_id": "<id>" }
```

An answer without `run_id` is a 502 with an explicit message.

## 4. Chat — step two

```
GET /chat/api/runs/{run_id}/events?after=0
Authorization: Bearer <accessToken>
Accept: text/event-stream
```

SSE frames. `data:` is optional on a line; each payload is one of:

| Payload | Meaning | Plugin mapping |
| --- | --- | --- |
| a bare JSON string, `"text"` | a token of the answer | `content` delta |
| `{"type":"text","text":…}` | same, object form | `content` delta |
| `{"type":"delta"｜"chunk"｜"token"｜"content",…}` | tolerated variants | `content` delta |
| `{"type":"model","model":…}` | the model actually served | rewrites `model` on every chunk |
| `{"type":"context","used":N}` | context tokens consumed | recorded per account; reported by `auth.usage` as the context window |
| `{"type":"error","message":…}` | run failed | terminates the stream with an error |
| `{"type":"done"}` / `[DONE]` | end of run | closes the stream |

**Why the shape tolerance matters.** Only the bare-string form was accepted
before, and it is what the site sends today. A change to the object form would
have produced *empty replies with no error at all* — the stream ends normally
with no content. The parser now accepts every form in the table, and anything
unrecognised that carries a single `text` field still counts as a delta.

## 5. Streaming output (OpenAI side)

Each text event becomes a `chat.completion.chunk`; the stream ends with
`finish_reason: "stop"` and `data: [DONE]`.

**Quota refusals.** The run can end with HTTP 200 and a *text* event that is a
notice ("you have reached your daily message limit"). The lane reads far enough
into the run to classify that **before committing response headers**, and then
returns a real `429` with `retry-after` instead of a stream. See
`src/core/quota.mjs`.

## 6. Model selection

The live catalogue is `GET /api/v1/chat/api/models` (chat-service path
on `api.infinall.ai`, Bearer access token). The route is VERIFIED to
exist: an unauthenticated call answers `401 "No authentication token
provided"`, not 404. The response shape — `{ models: [{ id, name,
provider, tag, locked }], access, council }` — is taken from the site's
own web client, which fetches the same URL and falls back to a hardcoded
list when the fetch has not answered; the response body itself has never
been observed live (it needs a real account), so `mapModels` is
defensive and any failure falls back to the seven-model list, never an
empty list. Entries with `locked: true` are skipped, exactly as the
site's picker does (locked means "Part of Infinall Pro").

The fallback list is the site's own hardcoded catalogue, taken verbatim
from the chat chunk of the web client bundle: `claude-fable-5-2`
("Claude Fable 5.2", the site's default model), `claude-opus-5-5`,
`gpt-6.2-astra`, `gpt-6.2-sol`, `claude-sonnet-5-5`, `FW-GLM-5.3`
("GLM 5.3" — the `FW-` prefix is part of the id) and `Kimi-K3.1-Pro`.
The site routes any id verbatim, and the `model` event reports the id
actually used. The `reasoning` flag on these entries is best-effort:
the site exposes one global Thinking control and the client bundle
carries no per-model reasoning flag, so the three Claude models
advertise reasoning and the rest do not.

## 6a. Timeouts — waiting for slow models

Three layers, all of which must hold for a turn to be cut off:

1. **Per-request timeout** (`timeoutMs`, default 600 s): time to first
   byte on the chat POST and on the events GET. A slow model that takes
   minutes to start is not cut off here.
2. **Idle watchdog** (`idleTimeoutMs`, default 120 s, `0` disables):
   abort only when NO chunk at all arrives for the whole window. The
   clock resets on every chunk, so a slow-but-alive stream is never
   killed for being slow; a dead stream still fails fast with
   `Stream idle timeout after … ms`. Both `toolTurn` and `streamTurn`
   pass the configured value into `sseLines`.
3. **AbortSignal**: the caller's cancellation (Magpie / the user) is
   forwarded to the chat POST and the events GET and stops the run
   upstream.

Both timeouts are plugin options (`timeoutMs`, `idleTimeoutMs`) and the
registry clamps them to 600 s. Arena is untouched (180 s per-request,
120 s idle default).

## 6b. Conversation sessions — one chat, memory preserved

Every request used to mint a fresh `conversation-<random>` id, so the
site recorded one brand-new sidebar chat per request (20+ in a few
minutes when an agent drove the lane) and each of those chats was
memory-less. Since 2.8.0 the lane keeps ONE active conversation per
account:

- **Reuse.** A follow-up reuses the active thread's id when the
  incoming transcript is a strict append of the stored one (hash-chain
  match: the stored chain is a prefix, the incoming chain adds one or
  two turns — one assistant reply and one new user turn; the longest
  matching chain wins). Anything else is a different conversation.
- **Memory.** The model never loses the context: every request sends
  the FULL transcript (`history` + `message`), and reuse happens only
  on a strict append, so the stored memory is always a prefix of the
  request's memory. The stored chain is the transcript most recently
  sent for the thread.
- **Cap.** At most 2 conversations per account (one active + one
  spare). A third distinct thread reuses the ACTIVE one instead of
  opening a third chat. A dead slot is replaced exactly once (the
  oldest dead one). `resolveInfinallConversation` is the single
  allocation point: no other path — including error paths — mints an
  id, so no new empty chat can be spawned silently.
- **State machine.** Each conversation is `idle` → `answering` →
  `idle` (answered) | `stuck` (no answer) → `refreshing` (the single
  refresh retry) → `idle` | `dead`. A `dead` thread is never reused,
  only replaced. Every transition is recorded on the record and logged
  (redacted: short id suffix only, no content, no titles). The store
  also tracks the in-flight turn (conversation, started at, last chunk
  at), so the plugin knows whether a request is answering or stuck.
- **Stuck detection.** A turn is stuck when the idle watchdog fires
  (`Stream idle timeout after … ms` — no chunk at all in the window),
  when the run ends with zero text, when the run fails with an
  `error` event, or when the chat POST answers 200 with no `run_id`.
  A quota refusal (429) is not stuck, and an abort is not stuck.
- **Single refresh retry.** On a stuck turn detected before the
  response is committed, the SAME conversation is refreshed once — same
  id, same message, same history — and the request is retried exactly
  once. A second no-answer fails closed with a precise 502 naming the
  reason. A stream that stalls AFTER the response was committed cannot
  be retried (the host is already reading it); it is marked `stuck`
  for the next request.
- **Fail-safe.** If the per-account store is unavailable, the lane
  falls back to one-shot behaviour for that request only (fresh id, no
  retry) and logs it. The transcript is still sent whole, so even the
  fallback preserves the model's memory.
- **Lifetime.** Threads expire after 24 h of disuse (TTL, same as the
  Arena lane) and are pruned, not reused. The store is in-memory only
  (per-account, in `account.state`): a process restart starts empty
  and the first request opens one new conversation.

## 7. Tools

No native function-calling channel. Tools ride a text convention:

- The declared tools are rendered into the prompt (`renderToolPrompt`).
- The model is told to reply with a fenced JSON block:
  `{"status":"need_tool","calls":[{"name":…,"arguments":{…}}]}`.
- The reply is parsed (`parseToolCalls`); unknown names and non-object
  arguments are dropped. `arguments` may be an object **or** a JSON string.
- Results come back as `role: "tool"` turns, folded in as
  `[Tool result for <name>]: …`.

There is no streaming tool-call path: a tool turn is collected in full, then
emitted as one `chat.completion` with `tool_calls`.

## 8. Attachments

**Not supported.** `doc_ids` is always `"[]"`. Models report
`attachment: false`, and an image/file part in the request is counted and
logged as dropped rather than silently discarded.

## 9. Usage and quota

No usage endpoint (`usagePath` is empty). `usage` returns
`{ plan, windows: [] }`, which is honest rather than invented. Quota pressure
surfaces only through refusals, which §5 turns into a 429.

## 10. Error mapping

| Upstream | To magpie | Notes |
| --- | --- | --- |
| 401 / 403 on refresh | 401 | account needs re-authentication |
| other refresh failures | 502 | body redacted, first 300 chars |
| events stream non-2xx | 429 if 429, else 502 | `Retry-After` forwarded untouched |
| `{"type":"error"}` mid-run | error frame in the stream | stream still terminates cleanly |
| quota notice inside a 200 | 429 + `retry-after` derived from the notice | §5 |
| any refusal with rate-limit headers | forwarded untouched | `Retry-After`, `x-ratelimit-*` |

## 11. Cancellation

The caller's `AbortSignal` is forwarded to both the chat POST and the events
GET, so cancelling stops the run upstream instead of letting it generate
against the account's quota.

## 12. What would break this

- A JSON (rather than multipart) chat body.
- `run_id` renamed, or events moved to a different path.
- Auth moving from a Bearer header to a query parameter.
- The site threading a `conversation_id` differently (e.g. expiring
  threads quickly, or ignoring the id): the lane's TTL and
  dead-replacement handle expiry, and the full transcript is re-sent on
  every request — including the refresh retry — so the model keeps its
  memory either way.
- The catalogue endpoint changing shape (the parser falls back to the
  seven-model list) or requiring different auth.

Each of these fails as a 502 carrying the upstream status, not as silent
corruption.
