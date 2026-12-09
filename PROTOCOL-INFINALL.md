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

**Failure.** A non-2xx preserves the upstream error status and safe retry
headers. The bridge does not retry a refused chat POST. A chat 401 drops the
matching cached access token so a later caller request can refresh it.
Malformed success payloads report `PROTOCOL_DRIFT` for `data.accessToken`
or `run_id`, without including the response body.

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
| `conversation_id` | `conversation-<uuid>` — an opaque thread ID scoped to the local session, credential, and endpoint (§6b). |
| `model` | requested model id (verbatim; the site routes it) |
| `history` | JSON array of the earlier turns |
| `doc_ids` | `"[]"` (attachments are not supported) |
| `user_seq` | index of the newest turn |
| `brand_id` | `""` |
| `web_search` | `"true"` / `"false"` (option `webSearch`) |
| `title` | `OpenCode / Magpie · <short opaque ID>` |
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
defensive. An unsuccessful refresh preserves the account's last good
catalogue, or the seven-model fallback on a cold start. The list refreshes
on demand after 10 minutes (or immediately with `refresh-models`). Entries
with `locked: true` are skipped, as in the site's picker.

The fallback list is the site's own hardcoded catalogue, taken verbatim
from the chat chunk of the web client bundle: `claude-fable-5-2`
("Claude Fable 5.2", the site's default model), `claude-opus-5-5`,
`gpt-6.2-astra`, `gpt-6.2-sol`, `claude-sonnet-5-5`, `FW-GLM-5.3`
("GLM 5.3" — the `FW-` prefix is part of the id) and `Kimi-K3.1-Pro`.
The plugin resolves known display names to their exact provider IDs,
including case, and passes unknown IDs unchanged so the site can decide
whether to accept them. The `model` event reports the id actually used. The `reasoning` flag on these entries is best-effort:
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

Equivalent calls within one model reply are emitted once, even if the
object members are reordered. Arrays retain their order. This is not an
exactly-once execution guarantee across host retries or separate turns.

### Protecting tool turns from host retries

An Infinall bridge client can include `X-Multiverse-Tool-Turn-Key` alongside
its stable conversation header for tool-enabled requests. Give each logical
model turn a different key and reuse it only when retrying that same turn.
Keys accept the same 1–256 ASCII letters, digits or `._:-` as session IDs.
The key stays local to the bridge. The guard does not require model-specific
support and works on both SSE and JSON replies.

A concurrent retry receives `409 tool_turn_in_flight`. Once a response
containing tool calls is issued, a retry receives
`409 tool_turn_already_issued`; the bridge never replays the response.
An attempt that finishes without issuing calls releases its reservation.
The guard does not know whether the host received or executed the original
calls. Check that outcome before attempting the action again. The ledger
holds only hashed keys and status, scoped to account and session (including
the agent scope when available). Protection lasts ten minutes after issue,
within the same plugin instance, with a limit of 256 tracked keys per
account. The guard rejects new protected turns when full rather than
forgetting live entries. Requests without the header use the normal flow.
There is no cross-restart or host-side exactly-once guarantee.

### Bounded input and interrupted streams

When `historyBudgetBytes` is exceeded (default 1 MiB), the bridge replaces
older history with an omission marker and retains the system/tool prompt
and four recent user turns with their replies and tool results. A high
context reading for the same conversation can lower the byte threshold.
The threshold is not an exact token count. If protected messages alone
are too large, the bridge returns `413 CONTEXT_BUDGET_EXCEEDED` rather
than truncating them or submitting a partial request.

On a transport disconnect after receiving data frames, the bridge can
reopen the same `run_id` up to three times. The received prefix is checked
using a rolling hash of complete frames; it is never inferred from byte
offsets or partial text. An incompatible replay or an unterminated result
fails with `STREAM_TRUNCATED`. HTTP refusals are not retried. This behavior
is covered by offline fixtures, not an authenticated live recovery test.
Only a final fenced `need_tool` block on a completed tool stream can
produce tool calls; bare JSON and earlier blocks cannot.

## 6b. One sidebar chat per local session

The bridge prefers a host session ID. The OpenCode 1.x / Magpie
`chat.headers` hook supplies it for Infinall requests. A bridge caller can
also use `X-Multiverse-Conversation-Id`, or forward `X-OpenCode-Session`.
Use a distinct stable value for each independent agent conversation, not
for each request. Values are case-sensitive and accept 1–256 ASCII letters,
digits, or `._:-`. The raw session identifier is never forwarded to
Infinall; the bridge derives an opaque UUID scoped to the configured
credential and endpoint. The same session can change models, compact
history, or restart the plugin without changing its remote ID.

When the chat hook also supplies a nonempty agent name, the bridge scopes
its conversation ID to the session and agent pair. It hashes the name
locally and forwards neither the name nor the scope header to Infinall.
Existing session-only sidebar chats are not modified; the first scoped
request can create a new chat. Two agents with the same name and session
ID cannot be distinguished unless the host gives them separate IDs.

If neither header carries a usable ID, the bridge compares a rolling
transcript digest to its recent in-memory chats. It reuses a chat only
when the new transcript strictly extends exactly one previous transcript.
Identical first prompts or ambiguous matches are not combined. History
rewrites, eviction, or a restart can prevent a match without a host ID.
The OpenCode 2.x SDK hook itself does not expose a session ID.

Each request sends its own `message`, `history`, and model ID; the bridge
never merges transcripts or deletes existing remote chats. A no-answer
retry uses the same ID and same request content. A second failure returns
an error without replacing the chat. Quota refusals and aborts are not
retried, and a failure after streaming starts is surfaced in that stream.

## 7. Tools

No native function-calling channel. Tools ride a text convention:

- The declared tools are rendered into the prompt (`renderToolPrompt`).
- The model is told to reply with a fenced JSON block:
  `{"status":"need_tool","calls":[{"name":…,"arguments":{…}}]}`.
- The reply is parsed (`parseToolCalls`); unknown names and non-object
  arguments are dropped. `arguments` may be an object **or** a JSON string.
- Results come back as `role: "tool"` turns, folded in as
  `[Tool result for <name>]: …`. Historical assistant tool calls are
  summarized by name only (`[Previous tool use: <name>]`); their
  arguments are not copied into the history. Actual tool results are
  still sent to continue the task.

Tool turns are collected and validated in full, then returned as OpenAI
SSE chunks when the caller sets `stream: true`, or as one JSON
`chat.completion` otherwise. A legacy `[Called ...]` or new tool-history
marker returned as the answer is not an executable call. The bridge retries
once in the same conversation with fixed formatting guidance, including for
text-only requests; if the retry is also invalid, it returns a 502 instead
of emitting an unvalidated call.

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
- The site changing how it threads `conversation_id` or rejecting the
  fixed ID after deleting or expiring the conversation. In that case
  the bridge surfaces the failure instead of allocating a new ID.
- The catalogue endpoint changing shape (the parser falls back to the
  seven-model list) or requiring different auth.

Each of these fails as a 502 carrying the upstream status, not as silent
corruption.
