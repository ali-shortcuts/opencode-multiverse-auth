// src/adapters/infinall.mjs — the Infinall Chat web lane.
//
// Infinall ships a marketing workspace (app.infinall.ai) whose chat answers
// an internal JSON API on api.infinall.ai. There is no public model
// catalogue and no public API key flow; the credential is the
// `refresh_token` cookie a browser login leaves behind, exchanged at
// /auth/refresh for a short-lived Bearer access token (the endpoint rotates
// the cookie on every refresh). Chat is a two-step dance:
//
//   POST /chat/api/chat                      multipart fields, -> {run_id}
//   GET  /chat/api/runs/{run_id}/events      SSE: text / model / context /
//                                            error / [DONE]
//
// The client keeps no server-side thread: every request carries the whole
// transcript (`history` + `message`), so the bridge is stateless apart from
// the access-token cache. Tools ride the honest JSON text convention; tool
// results are folded back as `[Tool result for <name>]:` user turns, and the
// system prompt is folded into the first user turn — exactly what the web
// client's own transcripts look like.

import { fingerprint } from "../core/cache.mjs"
import {
  normaliseInfinallRefresh,
  jwtExp,
  parseJsonSafe
} from "../core/session.mjs"
import { parseInfinallEvent, sseLines, openAiSseWriter, sseErrorResponse } from "../core/sse.mjs"
import { renderToolPrompt, parseToolCalls, toolCallPayload } from "../core/tools.mjs"
import { openVault, resolveCredential, defaultVaultPath } from "../core/vault.mjs"
import { classify, asRateLimit } from "../core/quota.mjs"
import { recordContext, contextUsage } from "../core/usage.mjs"
import { randomId } from "../core/uuid7.mjs"
import { fetchWithRedirects } from "../core/http.mjs"
import { isLoginOrChallengePage } from "../auth/validate.mjs"
import { browserAuthorize, handleAuthAction } from "../auth/host.mjs"

const ACCESS_EXPIRY_MARGIN_MS = 120_000
const TITLE_MAX_RUNES = 60

function truncateRunes(text, max) {
  const value = String(text || "")
  if (value.length <= max) return value
  return [...value].slice(0, max).join("")
}

function flattenContent(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part?.type === "text" || part?.type === "input_text") return part.text || ""
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (typeof content === "object" && typeof content.text === "string") {
    return content.text
  }
  return ""
}

// Splits the OpenAI transcript the way the web client lays it out:
// system/developer prompts fold into the first user turn, tool results
// become annotated user turns, and the trailing user message is `message`
// while everything before it rides in `history`.
// Counts non-text parts (image, file, audio) a caller sent. Neither lane can
// deliver them, so chat() warns once per request instead of dropping them in
// silence.
export function countNonTextParts(messages) {
  let n = 0
  for (const raw of Array.isArray(messages) ? messages : []) {
    const content = raw?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || typeof part === "string") continue
      if (part.type === "text" || part.type === "input_text") continue
      n++
    }
  }
  return n
}

export function splitMessages(messages, toolPrompt = "") {
  const systemParts = []
  if (toolPrompt) systemParts.push(toolPrompt)
  const toolNames = new Map()
  const convo = []

  for (const raw of Array.isArray(messages) ? messages : []) {
    const role = String(raw?.role || "").toLowerCase()
    const text = flattenContent(raw?.content)

    if (role === "system" || role === "developer") {
      if (text.trim()) systemParts.push(text)
      continue
    }

    if (role === "assistant") {
      let rendered = text
      const calls = raw?.tool_calls
      if (Array.isArray(calls) && calls.length) {
        const renderedCalls = calls
          .map((call) => {
            const name = call?.function?.name
            if (!name) return ""
            if (call?.id) toolNames.set(String(call.id), name)
            let args = call?.function?.arguments
            if (typeof args === "string") {
              const parsed = parseJsonSafe(args)
              args = parsed && typeof parsed === "object" ? parsed : args
            }
            return `${name}(${JSON.stringify(args ?? {})})`
          })
          .filter(Boolean)
          .join("; ")
        if (renderedCalls) {
          rendered = rendered ? `${rendered}\n[Called ${renderedCalls}]` : `[Called ${renderedCalls}]`
        }
      }
      if (rendered) convo.push({ role: "assistant", content: rendered })
      continue
    }

    if (role === "tool") {
      if (!text.trim()) continue
      const label =
        String(raw?.name || "") || toolNames.get(String(raw?.tool_call_id || "")) || ""
      convo.push({
        role: "user",
        content: label
          ? `[Tool result for ${label}]:\n${text}`
          : `[Tool result]:\n${text}`
      })
      continue
    }

    if (role === "user" && text) {
      convo.push({ role: "user", content: text })
    }
  }

  const lastUser = convo.map((m) => m.role).lastIndexOf("user")
  if (lastUser < 0) return null

  const message = convo[lastUser].content
  const history = [...convo.slice(0, lastUser), ...convo.slice(lastUser + 1)]

  // The conversation label the web client shows comes from the first user
  // turn, not the latest one.
  const firstUser = convo.find((m) => m.role === "user")
  const title = truncateRunes(firstUser?.content || message, TITLE_MAX_RUNES)

  if (systemParts.length) {
    const preamble = systemParts.join("\n\n")
    const firstUser = history.findIndex((m) => m.role === "user")
    if (firstUser >= 0) {
      history[firstUser] = {
        role: "user",
        content: `${preamble}\n\n${history[firstUser].content}`
      }
    } else {
      return {
        message: `${preamble}\n\n${message}`,
        history,
        userSeq: history.filter((m) => m.role === "user").length,
        title
      }
    }
  }

  return {
    message,
    history,
    userSeq: history.filter((m) => m.role === "user").length,
    title
  }
}

// --- conversation sessions -------------------------------------------------
//
// WHY THIS EXISTS — the defect it fixes.
//
// Every chat() call used to mint a brand-new `conversation-<random-uuid>`
// and send it as the `conversation_id` form field, so the site recorded one
// brand-new sidebar chat per request — 20+ chats in a few minutes when an
// agent drove the lane. Worse, each of those chats is memory-less on the
// site: a fresh thread cannot know what is in progress.
//
// The protocol doc used to call `conversation_id` "a client-side label, not
// a server thread". Live evidence from the owner contradicts the second half:
// the site persists one sidebar chat per distinct `conversation_id`, so the
// id IS the thread identity as far as the site's UI — and the model's
// memory — is concerned. The fix therefore treats the id as the thread:
//
//   * ONE active conversation per account. A follow-up reuses the active
//     thread's id, so the site keeps one chat and the model keeps its
//     context.
//   * MEMORY is carried by the transcript, not by the id alone. Every
//     request sends the FULL transcript (`history` + `message` — the split
//     of the caller's whole messages array), and reuse happens ONLY when
//     the incoming transcript is a strict append of the stored one, so the
//     stored memory is always a prefix of the request's memory. Nothing is
//     ever dropped by reuse. The single refresh retry re-sends the
//     IDENTICAL message + history + conversation_id, so a refresh can never
//     wipe the memory either.
//   * HARD CAP of 2 conversations per account (one active + one spare).
//     A third distinct thread never creates a third chat: it reuses the
//     active one. A dead slot is replaced — exactly one replacement —
//     never spawned alongside.
//   * EXPLICIT STATE MACHINE per conversation:
//     idle -> answering -> idle (answered) | stuck (no answer)
//     stuck -> refreshing (the single refresh retry) -> idle | dead
//     A record that reaches `dead` is never reused; it is only replaced.
//   * STUCK DETECTION rides the existing idle watchdog (sseLines throws
//     `Stream idle timeout after … ms` when no chunk arrives in the
//     window) plus the empty-answer check: a turn that ends with zero text
//     is a no-answer, not a tiny reply.
//   * SINGLE REFRESH RETRY, exactly once per request, same conversation,
//     same transcript. A second no-answer fails closed with a precise 502
//     — never a new chat, never a loop.
//   * FAIL-SAFE: if the per-account store is unavailable (anything throws
//     while reading it), the lane falls back to the old one-shot behaviour
//     for that request only — fresh id, no retry — and logs it. The
//     transcript is still sent whole, so even the fallback preserves the
//     model's memory; only the site-side thread grouping is lost.
//
// The store lives in `account.state` (per-account, keyed by the SHA-256
// credentialIdentity digest, exactly like Arena's `conversations` map), so
// two accounts can never share a thread. It is in-memory only: a process
// restart starts with an empty store and the first request opens one new
// conversation — the same as the old behaviour for exactly one request.
//
// No user content is ever stored in a record or written to a log line: a
// record holds only the id, the transcript hash chain, the state, the
// timestamps, the turn count and the transition log. The hash chain uses
// fingerprint(), which cache.mjs documents as the right hash for exactly
// this — a conversation hash-chain inside one account's own state.

export const INFINALL_CONVERSATION_LIMIT = 2
export const INFINALL_CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000
const INFINALL_CONVERSATION_STORE_KEY = "infinallConversations"
const INFINALL_MAX_TRANSITIONS = 8

/**
 * Thrown by a turn function when the run produced NO answer at all and the
 * response has not been committed yet, so chat() can refresh once and retry.
 * `reason` is one of "idle-timeout" | "empty" | "run-error" | "no-run-id".
 * It is never thrown for a quota refusal (that is a real 429), for an
 * abort (the caller cancelled), or for an HTTP failure (that has a status).
 */
export class InfinallNoAnswerError extends Error {
  /**
   * @param {string} reason
   * @param {string} [message]
   * @param {string} [conversationId]
   */
  constructor(reason, message, conversationId = "") {
    super(
      message ||
        `Infinall chat produced no answer (${reason}). ` +
          `Refresh the conversation once and retry; if the retry also ` +
          `produces no answer, fail closed.`
    )
    this.name = "InfinallNoAnswerError"
    this.code = "INFINALL_NO_ANSWER"
    this.reason = reason
    this.conversationId = conversationId
  }
}

/** @param {unknown} error @returns {boolean} */
export function isInfinallIdleTimeout(error) {
  return /^Stream idle timeout after \d+ ms$/.test(String(error?.message || ""))
}

/** @param {unknown} error @param {unknown} [signal] @returns {boolean} */
export function isInfinallAbort(error, signal) {
  return signal?.aborted === true || error?.name === "AbortError"
}

/** Short, content-free label for a conversation id in log lines. */
export function shortConversationId(id) {
  return String(id || "").slice(-8) || "?"
}

/**
 * hashInfinallTranscript(messages, model) -> string[].
 *
 * The append-only chain over the transcript the site actually receives
 * (the split form: history turns in order, then the newest user turn).
 * A follow-up is the stored chain plus at most one assistant reply and
 * one new user turn; anything else is a different conversation. The seed
 * carries the model, so two models never share a chain.
 *
 * @param {Array<{ role?: string, content?: string }>} messages
 * @param {string} model
 * @returns {string[]}
 */
export function hashInfinallTranscript(messages, model) {
  const hashes = []
  let acc = fingerprint(`infinall:${model}`)
  for (const message of Array.isArray(messages) ? messages : []) {
    acc = fingerprint(
      `${acc}|${String(message?.role || "").toLowerCase()}|${JSON.stringify(message?.content ?? "")}`
    )
    hashes.push(acc)
  }
  return hashes
}

/**
 * The per-account store, or null when it cannot be read (fail-safe: the
 * caller falls back to one-shot behaviour for that request and logs it).
 * The shape is validated, so a corrupt or foreign value in state can
 * never crash chat() — it is replaced with a fresh store.
 *
 * @param {import("../core/types.mjs").AccountContext} account
 * @returns {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null } | null}
 */
export function getInfinallConversationStore(account) {
  try {
    const state = account?.state
    if (!state || typeof state.get !== "function" || typeof state.set !== "function") {
      return null
    }
    const existing = state.get(INFINALL_CONVERSATION_STORE_KEY)
    if (existing && typeof existing === "object" && Array.isArray(existing.slots)) {
      return existing
    }
    const store = { slots: [], activeId: null, inFlight: null }
    state.set(INFINALL_CONVERSATION_STORE_KEY, store)
    return store
  } catch {
    return null
  }
}

/**
 * Drop expired slots (TTL) and clear pointers at them. Expired means the
 * site has long forgotten the thread; reusing it would post into a dead
 * chat, so it is evicted instead of reused.
 *
 * @param {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null }} store
 * @param {number} [now]
 */
export function pruneInfinallConversations(store, now = Date.now()) {
  const before = store.slots.length
  store.slots = store.slots.filter((slot) => now - slot.lastUsedAt <= INFINALL_CONVERSATION_TTL_MS)
  if (before !== store.slots.length) {
    const live = new Set(store.slots.map((slot) => slot.id))
    if (store.activeId && !live.has(store.activeId)) store.activeId = null
    if (store.inFlight && !live.has(store.inFlight.conversationId)) store.inFlight = null
  }
}

/**
 * Record one state transition on the record (bounded log) and, when a
 * logger is passed, emit the same line there. A transition to the state
 * the record already holds is a no-op: it is not a transition and it is
 * not logged. No user content ever reaches either log: only the short id,
 * the two states and the reason.
 *
 * @param {Object} record
 * @param {string} to
 * @param {string} reason
 * @param {number} [now]
 * @param {{ warn?: function(...unknown): void, debug?: function(...unknown): void } | null} [log]
 * @returns {Object} the record
 */
export function recordInfinallTransition(record, to, reason, now = Date.now(), log = null) {
  const from = record.state
  if (from === to) return record
  record.state = to
  record.transitions.push({ from, to, at: now, reason })
  while (record.transitions.length > INFINALL_MAX_TRANSITIONS) record.transitions.shift()
  const line =
    `infinall: conversation …${shortConversationId(record.id)} ${from} -> ${to} (${reason})`
  if (to === "stuck" || to === "refreshing" || to === "dead") log?.warn?.(line)
  else log?.debug?.(line)
  return record
}

/**
 * pickInfinallConversation(store, hashes) -> the reusable live record, or null.
 *
 * A stored thread matches only when its hash chain is a strict prefix of
 * the incoming transcript's chain and the incoming chain adds one or two
 * entries (one assistant reply and one new user turn). A dead record never
 * matches: a dead thread stays dead. An expired record is pruned first.
 * The longest matching chain wins.
 *
 * @param {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null }} store
 * @param {string[]} hashes
 * @param {number} [now]
 * @returns {Object | null}
 */
export function pickInfinallConversation(store, hashes, now = Date.now()) {
  pruneInfinallConversations(store, now)
  let best = null
  for (const entry of store.slots) {
    if (entry.state === "dead") continue
    const stored = entry.hashes
    if (!stored.length) continue
    const added = hashes.length - stored.length
    if (added < 1 || added > 2) continue
    if (hashes[hashes.length - 1] === stored[stored.length - 1]) continue
    let match = true
    for (let i = 0; i < stored.length; i += 1) {
      if (stored[i] !== hashes[i]) {
        match = false
        break
      }
    }
    if (match && (!best || stored.length > best.hashes.length)) best = entry
  }
  return best
}

/**
 * resolveInfinallConversation(store, hashes) -> { record, created, replacedId }.
 *
 * THE single allocation point. Every conversation id the lane ever sends
 * comes from here — no other path creates one, so no error path can
 * silently spawn a new empty chat. The policy, in order:
 *
 *   1. a live thread whose chain the transcript extends -> reuse it;
 *   2. a free slot (fewer than 2 conversations) -> create one;
 *   3. a dead slot exists -> replace the OLDEST dead one (exactly one
 *      replacement), carrying the new transcript's memory with it;
 *   4. two live slots and no match -> reuse the ACTIVE one (most
 *      recently used); if it is mid-turn, fall back to the spare. Never
 *      create a third.
 *
 * A new record starts with the incoming transcript's chain, and a
 * reused record's chain advances to it as well: the stored chain is the
 * transcript most recently SENT for this thread. That is what lets a
 * stuck thread heal — a follow-up extending the attempted transcript
 * still matches, so the next request reuses the thread instead of
 * orphaning it. Completion only confirms the chain (see
 * rememberInfinallConversation) and counts the turn. A turn that never
 * runs leaves the previous sent chain in place, so the next follow-up
 * still matches the thread it belongs to.
 *
 * @param {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null }} store
 * @param {string[]} hashes
 * @param {number} [now]
 * @returns {{ record: Object, created: boolean, replacedId: string | null }}
 */
export function resolveInfinallConversation(store, hashes, now = Date.now()) {
  pruneInfinallConversations(store, now)
  const reusable = pickInfinallConversation(store, hashes, now)
  if (reusable) {
    reusable.hashes = [...hashes]
    store.activeId = reusable.id
    return { record: reusable, created: false, replacedId: null }
  }

  const create = () => {
    const record = {
      id: `conversation-${randomId()}`,
      hashes: [...hashes],
      state: "idle",
      createdAt: now,
      lastUsedAt: now,
      turns: 0,
      transitions: []
    }
    store.slots.push(record)
    store.activeId = record.id
    return record
  }

  if (store.slots.length < INFINALL_CONVERSATION_LIMIT) {
    return { record: create(), created: true, replacedId: null }
  }

  const dead = store.slots
    .filter((slot) => slot.state === "dead")
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.createdAt - b.createdAt)
  if (dead.length) {
    const victim = dead[0]
    const replacedId = victim.id
    store.slots = store.slots.filter((slot) => slot !== victim)
    return { record: create(), created: true, replacedId }
  }

  // Two live slots and a transcript that extends neither: reuse the active
  // thread rather than opening a third chat. The spare is the fallback
  // when the active one is mid-turn.
  const active = store.slots.find((slot) => slot.id === store.activeId && slot.state !== "dead")
  const inFlightId = store.inFlight?.conversationId
  const spare = store.slots.find((slot) => slot.id !== inFlightId && slot.state !== "dead")
  const record = active && active.id !== inFlightId ? active : spare || active
  store.activeId = record.id
  return { record, created: false, replacedId: null }
}

/**
 * rememberInfinallConversation(store, hashes, conversationId) — confirm
 * a record's chain after a turn COMPLETED and count the turn. The chain
 * itself was already set when the turn was allocated (resolve), so this
 * only confirms it and does the completion bookkeeping. Returns the id
 * of a defensively evicted record (oldest, never the active one), or
 * null. The cap is enforced by resolve(); this is only the safety net
 * for a store that somehow grew past it.
 *
 * @param {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null }} store
 * @param {string[]} hashes
 * @param {string} conversationId
 * @param {number} [now]
 * @returns {string | null}
 */
export function rememberInfinallConversation(store, hashes, conversationId, now = Date.now()) {
  const record = store.slots.find((slot) => slot.id === conversationId)
  if (!record) return null
  record.hashes = [...hashes]
  record.lastUsedAt = now
  record.turns += 1
  if (store.slots.length <= INFINALL_CONVERSATION_LIMIT) return null
  const evictable = store.slots
    .filter((slot) => slot.id !== store.activeId)
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.createdAt - b.createdAt)
  if (!evictable.length) return null
  const victim = evictable[0]
  store.slots = store.slots.filter((slot) => slot !== victim)
  return victim.id
}

/** @param {{ slots: Array<Object>, inFlight: Object | null }} store @param {string} conversationId @param {number} [now] */
export function noteInfinallChunk(store, conversationId, now = Date.now()) {
  if (store.inFlight?.conversationId === conversationId) {
    store.inFlight.lastChunkAt = now
  }
}

/**
 * Mark a record stuck (answering/refreshing -> stuck) and clear the
 * in-flight marker. Called when a turn dies mid-stream, after the
 * response was already committed, so no retry is possible — but the next
 * request must know this thread is stuck, not answering.
 *
 * @param {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null }} store
 * @param {string} conversationId
 * @param {string} reason
 * @param {number} [now]
 * @param {{ warn?: function(...unknown): void, debug?: function(...unknown): void } | null} [log]
 */
export function noteInfinallStuck(store, conversationId, reason, now = Date.now(), log = null) {
  const record = store.slots.find((slot) => slot.id === conversationId)
  if (!record) return
  if (store.inFlight?.conversationId === conversationId) store.inFlight = null
  if (record.state === "answering" || record.state === "refreshing") {
    recordInfinallTransition(record, "stuck", reason, now, log)
  }
}

/**
 * completeInfinallTurn(store, conversationId, hashes, outcome) — the end
 * of a turn, from the progress callbacks. outcome:
 *   "complete" — the turn produced an answer: idle, chain advances
 *     (the memory is now known to include this transcript), turns++.
 *   "revert"   — no answer was produced but the thread is fine (quota
 *     refusal, caller cancelled, HTTP failure): idle, chain untouched.
 *   "error"    — the turn died after commit (already marked stuck by
 *     noteInfinallStuck): only the in-flight marker is cleared.
 * A record that is already idle or dead is left alone: completion is
 * idempotent, so a late callback can never resurrect or corrupt a thread.
 *
 * @param {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null }} store
 * @param {string} conversationId
 * @param {string[]} hashes
 * @param {string} outcome
 * @param {number} [now]
 * @param {{ warn?: function(...unknown): void, debug?: function(...unknown): void } | null} [log]
 */
export function completeInfinallTurn(store, conversationId, hashes, outcome, now = Date.now(), log = null) {
  const record = store.slots.find((slot) => slot.id === conversationId)
  if (!record) return
  if (store.inFlight?.conversationId === conversationId) store.inFlight = null
  if (record.state === "dead") return
  if (outcome === "complete") {
    if (record.state === "answering" || record.state === "refreshing") {
      recordInfinallTransition(record, "idle", "answered", now, log)
    }
    const evicted = rememberInfinallConversation(store, hashes, conversationId, now)
    if (evicted) log?.warn?.(`infinall: conversation cap safety net evicted …${shortConversationId(evicted)}`)
  } else if (outcome === "revert") {
    if (record.state === "answering" || record.state === "refreshing") {
      recordInfinallTransition(record, "idle", "reverted", now, log)
    }
  }
}

/**
 * infinallConversationSnapshot(store) -> redacted state summary. No full
 * ids, no titles, no content: only short id suffixes, states, turn
 * counts, timestamps and transition reasons. This is what "the plugin
 * knows whether it is answering or stuck" looks like from the outside.
 *
 * @param {{ slots: Array<Object>, activeId: string | null, inFlight: Object | null } | null} store
 * @returns {{ activeId: string | null, inFlight: Object | null, slots: Array<Object> } | null}
 */
export function infinallConversationSnapshot(store) {
  if (!store) return null
  return {
    activeId: store.activeId ? `…${shortConversationId(store.activeId)}` : null,
    inFlight: store.inFlight
      ? {
          conversationId: `…${shortConversationId(store.inFlight.conversationId)}`,
          startedAt: store.inFlight.startedAt,
          lastChunkAt: store.inFlight.lastChunkAt
        }
      : null,
    slots: store.slots.map((slot) => ({
      id: `…${shortConversationId(slot.id)}`,
      state: slot.state,
      turns: slot.turns,
      lastUsedAt: slot.lastUsedAt,
      transitions: slot.transitions.map((t) => ({ ...t }))
    }))
  }
}

export const infinallAdapter = {
  id: "infinall",
  label: "Infinall",
  sdk: "@ai-sdk/openai-compatible",

  // Bridge lane: the loader returns a translating fetch and chat requests
  // never leave this process in OpenAI shape.
  bridge: true,
  allowMultiAccount: true,
  minTokenLength: 8,

  notice:
    "Uses your own Infinall account through the same protocol as the " +
    "app.infinall.ai web client. The protocol is not a published API and " +
    "can change at any time; keep usage within the terms that apply to " +
    "your account.",

  actions: [
    { id: "diagnose", label: "Run a self-test" },
    { id: "refresh-usage", label: "Read usage again" },
    { id: "refresh-session", label: "Exchange the refresh token now" },
    { id: "browser-sign-in", label: "Sign in in your browser" },
    { id: "sign-in-status", label: "Show sign-in status" }
  ],

  // Provider actions the registry does not handle itself (browser
  // sign-in, sign-in status) are answered by the shared auth host.
  async action(name, ctx) {
    return handleAuthAction(name, { adapter: infinallAdapter, ...ctx })
  },

  defaults: {
    apiBase: "https://api.infinall.ai/api/v1",
    // Live model catalogue: GET /api/v1/chat/api/models (chat-service
    // path, Bearer access token). The route is VERIFIED to exist — an
    // unauthenticated call answers 401 "No authentication token
    // provided", not 404 — but the response SHAPE is not live-verified
    // (it needs a real account): mapModels parses the shape the site's
    // own web client expects ({ models: [{ id, name, provider, tag,
    // locked }], access, council }), and any failure falls back to the
    // seven-model list below, never an empty list.
    modelsPath: "/chat/api/models",
    usagePath: "",
    checkinPath: "",
    oauthTokenPath: "/auth/refresh",
    chatPath: "/chat/completions",
    // Slow models answer late: the per-request budget (time to first
    // byte on the chat POST and on the events GET) is 10 minutes. A
    // dead stream is still cut off by the idle watchdog below, so a
    // long timeout does not mean a hung request waits forever.
    timeoutMs: 600_000,
    // Idle watchdog: abort only when NO chunk at all arrives for this
    // long. A slow-but-alive stream resets the clock on every chunk, so
    // it is never killed for being slow. 0 disables the watchdog.
    idleTimeoutMs: 120_000,
    metaTimeoutMs: 20_000,
    maxRetries: 1,
    modelsTtlMs: 600_000,
    usageTtlMs: 45_000,
    webSearch: false,
    timeZone: "",
    browserUA:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) " +
      "Chrome/140.0.0.0 Safari/537.36"
  },

  // attachment stays false: sendChat posts multipart text fields only
  // (message, history, doc_ids "[]") and never uploads a file, so a file or
  // image part would be dropped silently. Advertising true made hosts offer
  // an attachment control that quietly lost the user's data.
  modelDefaults: {
    limit: { context: 200_000, output: 32_000 },
    tool_call: true,
    reasoning: false,
    attachment: false
  },

  // The full chat catalogue the site offers, taken VERBATIM from the
  // site's own web client bundle (app.infinall.ai chat chunk, the
  // hardcoded catalogue the picker falls back to when the live fetch has
  // not answered yet). It matches the seven models the picker shows on
  // the site, all "Unlimited" for the account that reported them.
  // - ids are the exact strings the site sends as `model` (note the
  //   "FW-" prefix on GLM and the capitalised Kimi id — they are part of
  //   the id, not display decoration);
  // - `name` is the site's display name, with " (Infinall)" appended so
  //   the lane is visible in a host that lists several providers;
  // - `reasoning` is best-effort, not a verified per-model flag: the
  //   site exposes one global Thinking control and the client bundle
  //   carries no per-model reasoning flag, so the three Claude models
  //   (the thinking family, and Fable 5.2 is the model the Thinking
  //   control was seen active on) advertise reasoning and the rest use
  //   the adapter default (false). The live catalogue fetch, when it
  //   answers, applies the same rule in mapModels.
  fallbackModels: {
    "claude-fable-5-2": {
      id: "claude-fable-5-2",
      name: "Claude Fable 5.2 (Infinall)",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
      attachment: false
    },
    "claude-opus-5-5": {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5 (Infinall)",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
      attachment: false
    },
    "gpt-6.2-astra": {
      id: "gpt-6.2-astra",
      name: "GPT-6.2 Astra (Infinall)",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    },
    "gpt-6.2-sol": {
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol (Infinall)",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    },
    "claude-sonnet-5-5": {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5 (Infinall)",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
      attachment: false
    },
    "FW-GLM-5.3": {
      id: "FW-GLM-5.3",
      name: "GLM 5.3 (Infinall)",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    },
    "Kimi-K3.1-Pro": {
      id: "Kimi-K3.1-Pro",
      name: "Kimi K3.1 Pro (Infinall)",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    }
  },

  /**
   * mapModels(payload, defaults) -> { [id]: model entry }
   *
   * Parses the live catalogue the site's web client fetches from
   * GET /api/v1/chat/api/models: `{ models: [{ id, name, provider, tag,
   * locked }], access, council }` (a bare array is accepted too). The
   * envelope shape comes from the client code, not from a live call —
   * the endpoint answers 401 without a token and the response body has
   * never been observed from this machine — so the parser is defensive:
   * anything unrecognised yields {} and the caller falls back to
   * fallbackModels. Entries with `locked: true` are skipped, exactly as
   * the site's own picker does (locked means "Part of Infinall Pro").
   *
   * @param {unknown} payload
   * @param {Object} defaults
   * @returns {Object}
   */
  mapModels(payload, defaults) {
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.models)
        ? payload.models
        : []
    const models = {}
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue
      if (entry.locked === true) continue
      const id = String(entry.id || "").trim()
      if (!id) continue
      const name = String(entry.name || id).trim()
      models[id] = {
        id,
        name: name.endsWith(" (Infinall)") ? name : `${name} (Infinall)`,
        limit: defaults.limit,
        tool_call: defaults.tool_call,
        reasoning: /^claude-/i.test(id),
        attachment: false
      }
    }
    return models
  },

  /**
   * session(account) -> access token.
   *
   * The registry's catalogue prefetch (and the refresh-session action)
   * ask the adapter for a session value and then build auth headers from
   * it via headers(). Infinall has no cookie session: the session value
   * IS the Bearer access token, minted by accessToken() (single-flighted
   * there, so a prefetch never pays for a second refresh).
   *
   * @param {import("../core/types.mjs").AccountContext} account
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<string>}
   */
  async session(account, { force = false } = {}) {
    return this.accessToken(account, { force })
  },

  /**
   * headers(account, sessionValue, extra) -> auth headers for the
   * catalogue prefetch. The session value is the access token (see
   * session()), so this is a Bearer header, not a cookie.
   *
   * @param {import("../core/types.mjs").AccountContext} account
   * @param {string} sessionValue
   * @param {Object} [extra]
   * @returns {Object}
   */
  headers(account, sessionValue, extra = {}) {
    return {
      "user-agent": account.userAgent,
      authorization: `Bearer ${sessionValue}`,
      ...extra
    }
  },

  // --- two-mode sign-in ---------------------------------------------------
  //
  // What the orchestrator may try, in order. Infinall has no sanctioned
  // OAuth (no authorize/token endpoint), but it does have a browser-
  // reachable mint endpoint: the site's own web client calls POST
  // /auth/refresh from app.infinall.ai and reads { data: { accessToken } }
  // back as JSON. A bookmarklet running on the provider page can make the
  // same call with the browser's own session and post the minted token to
  // the loopback server. The refresh_token cookie itself is httpOnly and
  // is never read by JavaScript — the mint endpoint is the only thing a
  // browser page can reach.
  //
  // Which origin the web client actually calls the mint on is NOT verified
  // from this machine: the bookmarklet tries the relative path first
  // (same origin, the web client's own call) and then the absolute API
  // base. If neither answers, the sign-in falls back to manual paste.
  auth: {
    strategies: ["browser-capture", "manual-paste", "env-file"],
    loginUrl: "https://app.infinall.ai/auth/login",
    tokenMintUrl: "https://api.infinall.ai/api/v1/auth/refresh",
    tokenMintPath: "/auth/refresh",
    tokenMintMethod: "POST",
    tokenPath: "data.accessToken",
    probeUrl: "https://api.infinall.ai/api/v1/auth/refresh",
    cookieNames: ["refresh_token"],
    headerNames: ["refresh_token"],
    successMatcher: "data.accessToken",
    challengeMatcher: "just a moment|cloudflare|captcha|verify you are human"
  },

  methods(opts) {
    return [
      {
        // The browser method is first: the host offers it as the default
        // and keeps the paste method as the fallback.
        type: "oauth",
        label:
          "Sign in in your browser — the plugin opens the login page and " +
          "receives the session automatically (no copy-paste)",
        authorize: () =>
          browserAuthorize(infinallAdapter, {
            vaultPath: opts?.vaultPath,
            vaultEnabled: opts?.vault !== false
          })
      },
      {
        type: "api",
        label:
          "Infinall refresh_token cookie (paste the cookie value, a Cookie " +
          "header, or credential.json from app.infinall.ai)",
        placeholder: "refresh_token=…  |  {…credential.json…}"
      }
    ]
  },

  credentialOf(auth) {
    if (!auth) return null
    const raw =
      (auth.type === "api" && auth.key) ||
      (auth.type === "oauth" && (auth.refresh || auth.access)) ||
      ""
    const text = String(raw).trim()
    if (!text) return null
    // A bare JWT is a direct access token; everything else is a refresh
    // token in one of the paste formats.
    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(text)) {
      return { kind: "access", value: text }
    }
    const refresh = normaliseInfinallRefresh(text)
    if (refresh) return { kind: "refresh", value: refresh }
    return null
  },

  /**
   * probeCredential(credential, { fetch }) -> { ok, credential? } |
   *   { ok: false, kind: "auth" | "challenge" | "error" }
   *
   * One lightweight request that proves the credential authenticates.
   * A refresh credential is proven by exchanging it at /auth/refresh —
   * the same call the adapter makes on first use. That endpoint rotates
   * the cookie on every call, so the probe returns the ROTATED value when
   * one is set (the pasted value stops working the moment it is used);
   * the orchestrator persists the rotated value, not the pasted one.
   * A bare-JWT access credential has no cheap probe — the adapter uses
   * it as-is and the first chat is the verification — so it is accepted
   * here and the docs say so.
   *
   * @param {import("../core/types.mjs").AuthCredential} credential
   * @param {{ fetch?: function(string, object): Promise<unknown> }} [deps]
   */
  async probeCredential(credential, { fetch: fetchFn = globalThis.fetch } = {}) {
    if (!credential || typeof credential.value !== "string" || !credential.value) {
      return { ok: false, kind: "auth" }
    }
    if (credential.kind === "access") return { ok: true, credential }
    if (credential.kind !== "refresh") return { ok: false, kind: "auth" }
    let response
    try {
      response = await fetchWithRedirects(fetchFn, this.auth.probeUrl, {
        method: "POST",
        headers: {
          accept: "application/json",
          cookie: `refresh_token=${credential.value}`
        }
      })
    } catch {
      return { ok: false, kind: "error" }
    }
    const bodyText = await response.text().catch(() => "")
    const { html, challenge } = isLoginOrChallengePage({
      status: response.status,
      contentType: response.headers.get("content-type") || "",
      body: bodyText
    })
    if (html && challenge) return { ok: false, kind: "challenge" }
    if (response.status === 401 || response.status === 403) return { ok: false, kind: "auth" }
    if (!response.ok) return { ok: false, kind: "error" }
    const payload = parseJsonSafe(bodyText)
    if (!payload?.data?.accessToken) return { ok: false, kind: "auth" }
    const rotated = (response.headers.get("set-cookie") || "")
      .split(/,(?=[^;]+?=)/)
      .map((part) => part.trim())
      .map((part) => part.split(";", 1)[0])
      .map((pair) => pair.split("=", 2))
      .find(([name]) => name.trim() === "refresh_token")?.[1]
    return {
      ok: true,
      credential:
        rotated && rotated !== credential.value
          ? { kind: "refresh", value: rotated }
          : credential
    }
  },

  // --- access token lifecycle -------------------------------------------

  async accessToken(account, { force = false } = {}) {
    const state = account.state
    const cached = state.get("access")
    const now = Date.now()
    if (
      !force &&
      cached &&
      cached.token &&
      cached.expires - now > ACCESS_EXPIRY_MARGIN_MS
    ) {
      return cached.token
    }

    return account.singleFlight("access", async () => {
      const fresh = state.get("access")
      if (
        !force &&
        fresh &&
        fresh.token &&
        fresh.expires - Date.now() > ACCESS_EXPIRY_MARGIN_MS
      ) {
        return fresh.token
      }

      const credential = account.credential
      if (credential.kind === "access") {
        return credential.value
      }

      // The token in auth.json is the one the user pasted. Once the site
      // rotates it, that one is dead — the live one is in the vault (and in
      // memory for this process). Try the freshest value we have.
      const refreshValue = state.get("refreshToken") || credential.value
      const response = await account.raw("/auth/refresh", {
        method: "POST",
        headers: {
          accept: "application/json",
          "user-agent": account.userAgent,
          cookie: `refresh_token=${refreshValue}`
        }
      })

      if (!response.ok) {
        const body = (await response.text().catch(() => "")).slice(0, 300)
        const error = new Error(
          `Infinall token refresh failed (HTTP ${response.status}): ${body || "no body"}. ` +
            `The refresh_token may have been rotated or expired — sign in to ` +
            `app.infinall.ai again and paste the new cookie.`
        )
        error.status = response.status === 401 || response.status === 403 ? 401 : 502
        throw error
      }

      const payload = parseJsonSafe(await response.text().catch(() => ""))
      const accessToken = payload?.data?.accessToken
      if (!accessToken) {
        throw new Error("Infinall token refresh returned no accessToken.")
      }

      const rotated = (response.headers.get("set-cookie") || "")
        .split(/,(?=[^;]+?=)/)
        .map((part) => part.trim())
        .map((part) => part.split(";", 1)[0])
        .map((pair) => pair.split("=", 2))
        .find(([name]) => name.trim() === "refresh_token")?.[1]

      if (rotated && rotated !== refreshValue) {
        state.set("refreshToken", rotated)
        // Persist against the *original* credential: it is what auth.json
        // holds, so the rotated value can be found again after a restart.
        account.vault?.set(credential.value, rotated)
        account.onRotate?.(rotated)
      }

      const expSeconds = jwtExp(accessToken) || Math.floor(Date.now() / 1000) + 900
      state.set("access", {
        token: accessToken,
        expires: expSeconds * 1000
      })
      return accessToken
    })
  },

  // --- chat --------------------------------------------------------------

  async chat(account, body, ctx) {
    const opts = ctx.opts
    // Idle watchdog for the event stream, from the clamped registry
    // config (default 120s, 0 disables). A slow-but-alive stream resets
    // the clock on every chunk, so it is never killed for being slow;
    // only a stream that goes quiet for the whole window is cut off. The
    // per-request timeout (cfg.timeoutMs, default 600s) still bounds
    // time-to-first-byte on the chat POST and the events GET.
    const idleTimeoutMs = Number.isInteger(ctx.cfg?.idleTimeoutMs)
      ? ctx.cfg.idleTimeoutMs
      : 120_000
    const requested = String(body?.model || "").trim() || "claude-opus-5-5"
    const toolPrompt = renderToolPrompt(body?.tools, body?.tool_choice)
    const split = splitMessages(body?.messages, toolPrompt)

    const dropped = countNonTextParts(body?.messages)
    if (dropped) {
      ctx.log?.warn?.(
        `infinall: dropped ${dropped} attachment part(s) — this lane has no upload path`
      )
    }

    if (!split) {
      const { status, body: payload } = sseErrorResponse(400, "No user message in the request.")
      return new Response(payload, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    let access
    try {
      access = await this.accessToken(account)
    } catch (error) {
      const { status, body: payload } = sseErrorResponse(
        error.status || 502,
        error.message
      )
      return new Response(payload, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    // --- conversation session: reuse the thread, preserve its memory ----
    //
    // The transcript the caller sent IS the memory: split.history holds
    // every earlier turn and split.message is the newest one. The hash
    // chain over that transcript is the reuse key — a follow-up is only
    // matched when it strictly extends the stored chain, so the stored
    // memory is always a prefix of the request's memory and reuse can
    // never drop a turn. resolveInfinallConversation is the ONLY place a
    // conversation id is ever minted, so no path — including error paths —
    // can silently spawn a new empty chat.
    const chain = hashInfinallTranscript(
      [...split.history, { role: "user", content: split.message }],
      requested
    )
    const store = getInfinallConversationStore(account)
    let record = null
    let conversationId
    if (store) {
      const allocation = resolveInfinallConversation(store, chain)
      record = allocation.record
      if (allocation.created) {
        ctx.log?.warn?.(
          `infinall: new conversation …${shortConversationId(record.id)}` +
            (allocation.replacedId
              ? ` (replaced dead …${shortConversationId(allocation.replacedId)}; at most ${INFINALL_CONVERSATION_LIMIT} conversations per account)`
              : ` (slot ${store.slots.length} of ${INFINALL_CONVERSATION_LIMIT})`)
        )
      } else {
        ctx.log?.debug?.(`infinall: reusing conversation …${shortConversationId(record.id)}`)
      }
      recordInfinallTransition(
        record,
        "answering",
        allocation.created ? "new-conversation" : "reuse",
        Date.now(),
        ctx.log
      )
      store.inFlight = {
        conversationId: record.id,
        startedAt: Date.now(),
        lastChunkAt: Date.now()
      }
      conversationId = record.id
    } else {
      // Fail-safe: the store is unavailable, so this request is one-shot
      // (fresh id, no reuse, no refresh retry), exactly as before. The
      // transcript is still sent whole, so the model keeps its memory;
      // only the site-side thread grouping is lost for this request.
      conversationId = `conversation-${randomId()}`
      ctx.log?.warn?.(
        "infinall: conversation store unavailable — one-shot conversation (no reuse, no refresh retry)"
      )
    }

    // Progress callbacks for the turn functions. Every call is guarded:
    // state tracking must never break a turn. onDone fires at most once
    // per request, so the retry's turn can still complete the record.
    const guardProgress = (fn) => (...args) => {
      try {
        fn(...args)
      } catch {
        // State tracking never breaks a turn.
      }
    }
    let turnDone = false
    const progress =
      store && record
        ? {
            conversationId: record.id,
            onChunk: guardProgress(() => noteInfinallChunk(store, record.id)),
            onStuck: guardProgress((reason) =>
              noteInfinallStuck(store, record.id, reason, Date.now(), ctx.log)
            ),
            onDone: guardProgress((outcome) => {
              if (turnDone) return
              turnDone = true
              completeInfinallTurn(store, record.id, chain, outcome, Date.now(), ctx.log)
            })
          }
        : null

    const timeZone =
      opts.timeZone ||
      (globalThis.Intl?.DateTimeFormat
        ? (() => {
            try {
              return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
            } catch {
              return "UTC"
            }
          })()
        : "UTC")

    const sendChat = async (token) => {
      // ctx.fetch carries the caller's abort signal.
      const form = new FormData()
      form.append("message", split.message)
      // The resolved conversation: reused across follow-ups, so the site
      // keeps one chat and the model keeps its memory. A fresh id is
      // minted ONLY by resolveInfinallConversation, never here.
      form.append("conversation_id", conversationId)
      form.append("model", requested)
      form.append("history", JSON.stringify(split.history))
      form.append("doc_ids", "[]")
      form.append("user_seq", String(split.userSeq))
      form.append("brand_id", "")
      form.append("web_search", opts.webSearch === true ? "true" : "false")
      form.append("title", split.title)
      form.append("time_zone", timeZone)

      return (ctx.fetch || account.raw)("/chat/api/chat", {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "user-agent": account.userAgent
        },
        body: form
      })
    }

    // One attempt: chat POST (with the auth retry that already existed),
    // run_id, events GET, and the turn itself. Returns { response,
    // turnRan }: turnRan is false when the turn never started (HTTP
    // failure), so the caller knows to revert the record to idle instead
    // of leaving it "answering". Throws InfinallNoAnswerError only when
    // the turn produced no answer at all before the response was
    // committed — that is the one case the caller retries.
    const attempt = async () => {
      let response = await sendChat(access)
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {})
        access = await this.accessToken(account, { force: true })
        response = await sendChat(access)
      }

      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300)
        const { status, body: payload, headers: errorHeaders } = sseErrorResponse(
          response.status === 429 ? 429 : 502,
          `Infinall chat failed (HTTP ${response.status}): ${detail || "no body"}`,
          response
        )
        return { response: new Response(payload, { status, headers: errorHeaders }), turnRan: false }
      }

      const start = parseJsonSafe(await response.text().catch(() => ""))
      const runId = String(start?.run_id || "")
      if (!runId) {
        // A 200 with no run means the run never started: no answer.
        if (progress) {
          throw new InfinallNoAnswerError(
            "no-run-id",
            "Infinall chat answered without a run_id.",
            progress.conversationId
          )
        }
        const { status, body: payload } = sseErrorResponse(
          502,
          "Infinall chat answered without a run_id."
        )
        return {
          response: new Response(payload, {
            status,
            headers: { "content-type": "application/json" }
          }),
          turnRan: false
        }
      }

      const events = await (ctx.fetch || account.raw)(
        `/chat/api/runs/${encodeURIComponent(runId)}/events?after=0`,
        {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            authorization: `Bearer ${access}`,
            "user-agent": account.userAgent
          }
        }
      )

      if (!events.ok) {
        const detail = (await events.text().catch(() => "")).slice(0, 300)
        const { status, body: payload, headers: errorHeaders } = sseErrorResponse(
          events.status === 429 ? 429 : 502,
          `Infinall event stream failed (HTTP ${events.status}): ${detail || "no body"}`,
          events
        )
        return { response: new Response(payload, { status, headers: errorHeaders }), turnRan: false }
      }

      const wantsTools = Array.isArray(body?.tools) && body.tools.length > 0
      const turnResponse = wantsTools
        ? await this.toolTurn(events.body, requested, body.tools, account, {
            signal: ctx.signal,
            toolChoice: body.tool_choice,
            idleTimeoutMs,
            progress
          })
        : await this.streamTurn(events.body, requested, account, {
            signal: ctx.signal,
            idleTimeoutMs,
            progress
          })
      return { response: turnResponse, turnRan: true }
    }

    // Exactly one refresh retry per request. The refresh re-sends the
    // SAME conversation and the SAME transcript (message + history), so
    // the model's memory survives it: a refresh that wiped the memory
    // would be as bad as a new chat. A second no-answer fails closed with
    // a precise 502 — never a new chat, never a loop.
    let refreshed = false
    for (;;) {
      try {
        const { response, turnRan } = await attempt()
        if (!turnRan) progress?.onDone?.("revert")
        return response
      } catch (error) {
        if (error?.code === "INFINALL_NO_ANSWER" && progress && record && !refreshed) {
          refreshed = true
          recordInfinallTransition(record, "stuck", error.reason, Date.now(), ctx.log)
          recordInfinallTransition(record, "refreshing", "single-refresh-retry", Date.now(), ctx.log)
          store.inFlight = {
            conversationId: record.id,
            startedAt: Date.now(),
            lastChunkAt: Date.now()
          }
          continue
        }
        if (error?.code === "INFINALL_NO_ANSWER") {
          if (record) {
            recordInfinallTransition(
              record,
              "dead",
              `no-answer-after-refresh:${error.reason}`,
              Date.now(),
              ctx.log
            )
            if (store) store.inFlight = null
          }
          const { status, body: payload } = sseErrorResponse(
            502,
            `Infinall chat produced no answer (${error.reason}) after one conversation refresh and retry. ` +
              `The conversation was kept — no new chat was opened. Try the request again, or start a new conversation.`
          )
          return new Response(payload, {
            status,
            headers: { "content-type": "application/json" }
          })
        }
        // Any other failure: the thread itself is fine, so revert it to
        // idle (the next request can reuse it) and propagate as today.
        if (record) {
          recordInfinallTransition(
            record,
            "idle",
            isInfinallAbort(error, ctx.signal) ? "aborted" : "error",
            Date.now(),
            ctx.log
          )
          if (store) store.inFlight = null
        }
        throw error
      }
    }
  },

  // Full transcript collected, parsed for the need_tool convention, and
  // either emitted as tool_calls or as a plain reply.
  //
  // The whole turn is buffered here by design (a tool call is only valid
  // once the model has finished writing it), so the buffer is capped: a
  // runaway turn fails with a clear error instead of growing without bound.
  async toolTurn(upstream, requestedModel, tools, accountRef = null, { signal, toolChoice, idleTimeoutMs, progress } = {}) {
    let text = ""
    let routed = requestedModel
    let failure = ""
    let failureKind = "" // "run" (upstream error event) | "overflow" (local 1 MiB bound)
    const MAX_TOOL_TEXT_BYTES = 1024 * 1024

    try {
      for await (const line of sseLines(upstream, { signal, idleTimeoutMs })) {
        const event = parseInfinallEvent(line.replace(/^data:\s?/, ""))
        if (event.kind === "done") break
        if (event.kind === "text") {
          text += event.text
          progress?.onChunk?.()
          if (text.length > MAX_TOOL_TEXT_BYTES) {
            failure = "Infinall turn exceeded the 1 MiB tool-turn buffer"
            failureKind = "overflow"
            break
          }
        } else if (event.kind === "model") {
          routed = event.model
          progress?.onChunk?.()
        } else if (event.kind === "context") {
          recordContext(accountRef, event.context)
          progress?.onChunk?.()
        } else if (event.kind === "error") {
          failure = event.message
          failureKind = "run"
        }
      }
    } catch (error) {
      // The idle watchdog firing means the run went quiet: no answer.
      // Anything else (abort, network) propagates as today; chat()
      // reverts the conversation to idle for those.
      if (progress && isInfinallIdleTimeout(error)) {
        throw new InfinallNoAnswerError(
          "idle-timeout",
          `Infinall run went quiet for ${idleTimeoutMs} ms with no chunk.`,
          progress.conversationId
        )
      }
      throw error
    }

    if (failure) {
      // An upstream error event is a run that produced no answer: the
      // single refresh retry applies. A local bound breach is not.
      if (progress && failureKind === "run") {
        throw new InfinallNoAnswerError(
          "run-error",
          `Infinall run error: ${failure}`,
          progress.conversationId
        )
      }
      progress?.onDone?.("revert")
      const { status, body } = sseErrorResponse(502, `Infinall run error: ${failure}`)
      return new Response(body, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    // No text at all is no answer at all — not a tiny reply.
    if (progress && !text.trim()) {
      throw new InfinallNoAnswerError(
        "empty",
        "Infinall run ended without any text.",
        progress.conversationId
      )
    }

    const { calls, preamble, error } = parseToolCalls(text, tools, { toolChoice })
    if (error === "tool-required") {
      progress?.onDone?.("revert")
      const { status, body } = sseErrorResponse(
        502,
        "The model did not call a tool, but tool_choice required one. " +
          "The reply was plain text, so there is no tool result to return."
      )
      return new Response(body, {
        status,
        headers: { "content-type": "application/json" }
      })
    }
    const id = `chatcmpl-${randomId().replace(/-/g, "").slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)

    if (calls.length) {
      progress?.onDone?.("complete")
      const payload = {
        id,
        object: "chat.completion",
        created,
        model: routed,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: preamble || null,
              tool_calls: toolCallPayload(calls)
            },
            finish_reason: "tool_calls"
          }
        ]
      }
      return new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" }
      })
    }

    progress?.onDone?.("complete")
    const payload = {
      id,
      object: "chat.completion",
      created,
      model: routed,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop"
        }
      ]
    }
    return new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json" }
    })
  },

  // Streams the run's text events through as OpenAI chunks.
  //
  // A quota refusal can arrive as a perfectly normal 200 stream, so the turn
  // is read up to the point where the text can no longer be a canned notice
  // before any header is committed. A refusal then becomes a real 429 that
  // magpie can rest the account on; a genuine reply starts streaming at that
  // same moment, so a real answer is not buffered to the end.
  async streamTurn(upstream, requestedModel, accountRef = null, { signal, idleTimeoutMs, progress } = {}) {
    const writer = openAiSseWriter()
    writer.setModel(requestedModel)
    let routed = requestedModel

    // Phase 1: read until the verdict is in.
    let pending = ""
    let verdict = null // "prose" | "quota"
    let failure = ""
    let upstreamDone = false
    let iterator = sseLines(upstream, { signal, idleTimeoutMs })[Symbol.asyncIterator]()

    const readOne = async () => {
      const step = await iterator.next()
      if (step.done) {
        upstreamDone = true
        return null
      }
      // Any event proves the stream is alive: the stuck detector watches
      // this clock (see noteInfinallChunk).
      progress?.onChunk?.()
      return parseInfinallEvent(String(step.value).replace(/^data:\s?/, ""))
    }

    // Close the upstream iterator before throwing out of phase 1: leaving
    // it suspended would leave its idle timer armed and its reader locked.
    const closeUpstream = async () => {
      try {
        await iterator.return?.()
      } catch {
        // Already finished.
      }
    }

    try {
      while (!verdict) {
        const event = await readOne()
        if (!event) break
        if (event.kind === "done") break
        if (event.kind === "error") {
          // An upstream error event before commit is a run that produced
          // no answer: the single refresh retry applies.
          if (progress) {
            await closeUpstream()
            throw new InfinallNoAnswerError(
              "run-error",
              `Infinall run error: ${event.message}`,
              progress.conversationId
            )
          }
          failure = event.message
          break
        }
        if (event.kind === "model") {
          routed = event.model
          writer.setModel(routed)
          continue
        }
        if (event.kind === "context") {
          // Real usage the site reports; keep it instead of dropping it.
          recordContext(accountRef, event.context)
          continue
        }
        if (event.kind !== "text") continue

        pending += event.text
        const hit = classify(pending)
        if (hit.denial) {
          verdict = "quota"
          var quotaHit = hit
          break
        }
        if (pending.length >= 160) verdict = "prose"
      }
    } catch (error) {
      // A NoAnswerError thrown by the loop body (run-error event) must
      // propagate: catching it here would swallow the retry signal.
      if (error?.code === "INFINALL_NO_ANSWER") throw error
      // The idle watchdog firing means the run went quiet: no answer.
      // Anything else (abort, network, bounds) keeps today's path — an
      // error frame in the stream — and the conversation reverts to idle.
      if (progress && isInfinallIdleTimeout(error)) {
        await closeUpstream()
        throw new InfinallNoAnswerError(
          "idle-timeout",
          `Infinall run went quiet for ${idleTimeoutMs} ms with no chunk.`,
          progress.conversationId
        )
      }
      failure = error?.message || "Infinall stream failed"
      progress?.onDone?.("revert")
    }

    // A turn that ends with zero text is no answer at all — not a tiny
    // reply. (Without session tracking this stays the old behaviour: an
    // empty stream is returned as an empty prose completion.)
    if (progress && !verdict && !failure && pending === "") {
      await closeUpstream()
      throw new InfinallNoAnswerError(
        "empty",
        "Infinall run ended without any text.",
        progress.conversationId
      )
    }

    // A short stream that said nothing at all is finished here, not streamed.
    if (!verdict && !upstreamDone && !failure) {
      // No verdict and not finished = the stream ended. Empty or short text
      // that is not a notice is still a real (if tiny) answer.
      verdict = "prose"
    }
    if (!verdict && upstreamDone && !failure) {
      const hit = classify(pending)
      if (hit.denial) {
        verdict = "quota"
        var quotaHit = hit
      } else {
        verdict = "prose"
      }
    }

    // Phase 2a: a refusal is a 429 before a single byte of stream goes out.
    if (verdict === "quota") {
      // A refusal is not a stuck conversation: the thread is fine.
      progress?.onDone?.("revert")
      const limit = asRateLimit(quotaHit, { label: "Infinall" })
      return new Response(JSON.stringify(limit.body), {
        status: limit.status,
        headers: {
          "content-type": "application/json",
          ...(limit.retryAfter ? { "retry-after": String(limit.retryAfter) } : {})
        }
      })
    }

    // Phase 2b: a real answer, streamed from what was already read.
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder()
        const push = (chunk) => controller.enqueue(encoder.encode(chunk))
        push(writer.chunk({ role: "assistant", content: "" }))
        if (pending) push(writer.chunk({ content: pending }))

        try {
          for (;;) {
            const event = await readOne()
            if (!event) break
            if (event.kind === "done") break
            if (event.kind === "text") push(writer.chunk({ content: event.text }))
            else if (event.kind === "model") {
              routed = event.model
              writer.setModel(routed)
            } else if (event.kind === "error") {
              // The response is already committed, so no retry is
              // possible — but the conversation must be marked stuck so
              // the next request knows it is not answering.
              failure = event.message
              progress?.onStuck?.("run-error")
            }
          }
        } catch (error) {
          failure = error?.message || "Infinall stream failed"
          if (isInfinallAbort(error, signal)) progress?.onDone?.("revert")
          else if (isInfinallIdleTimeout(error)) progress?.onStuck?.("idle-timeout")
          else progress?.onStuck?.("stream-error")
        }

        if (failure) {
          push(
            `data: ${JSON.stringify({
              error: { message: `Infinall run error: ${failure}`, type: "upstream_error" }
            })}\n\n`
          )
        }
        push(writer.chunk({}, "stop"))
        push(writer.done())
        controller.close()
        // The turn is over: complete means the answer arrived (the chain
        // advances), error means it died after commit (already stuck).
        progress?.onDone?.(failure ? "error" : "complete")
      }
    })

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive"
      }
    })
  },

  // --- usage -------------------------------------------------------------

  // Called by the registry with whatever the usage endpoint returned. This
  // lane has no usage endpoint, so it reports the context reading instead —
  // a real number the run stream gave us, not an invented quota percentage.
  mapUsage(_raw, plan) {
    return { plan, windows: [] }
  },

  // The registry's usage() prefers this when present: per-account, from the
  // run stream rather than an endpoint.
  contextUsage(account, { contextLimit } = {}) {
    return contextUsage(account, { plan: "Infinall", contextLimit })
  },

  // --- auth.refresh hook -------------------------------------------------

  async refreshAuth(auth, account) {
    if (account?.credential?.kind !== "refresh") return auth
    // Prefer this process's rotation, then the vault's, then nothing.
    const rotated =
      account.state.get("refreshToken") ||
      resolveCredential(account.vault, account.credential.value)
    if (!rotated || rotated === account.credential.value) return auth
    return { ...auth, key: rotated, type: auth.type || "api" }
  }
}
