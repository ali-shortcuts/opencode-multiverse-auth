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
// Every request carries the whole transcript (`history` + `message`),
// and the bridge uses a separate conversation ID per logical session.
// Tools ride the honest JSON text convention; tool
// results are folded back as `[Tool result for <name>]:` user turns, and the
// system prompt is folded into the first user turn — exactly what the web
// client's own transcripts look like.

import { resolveCatalogueModel } from "../core/models.mjs"
import { createHash } from "node:crypto"
import { credentialIdentity } from "../core/cache.mjs"
import { normaliseBaseURL } from "../core/url.mjs"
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
import { PROTOCOL_ERROR_GUIDANCE, failureCodeForStatus } from "../core/errors.mjs"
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

function historyToolName(name) {
  return typeof name === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(name) ? name : ""
}

export function splitMessages(messages, toolPrompt = "", historyBytes = Infinity) {
  const systemParts = []
  if (toolPrompt) systemParts.push(toolPrompt)
  const toolNames = new Map()
  const convo = []
  const userStarts = []

  for (const raw of Array.isArray(messages) ? messages : []) {
    const role = String(raw?.role || "").toLowerCase()
    const text = flattenContent(raw?.content)

    if (role === "system" || role === "developer") {
      if (text.trim()) systemParts.push(text)
      continue
    }

    if (role === "assistant") {
      // The website accepts text roles only. Preserve the tool names and
      // the assistant's prose, but never serialize old arguments as a
      // pseudo-call the next model might mistake for its own output.
      const names = new Set()
      for (const call of Array.isArray(raw?.tool_calls) ? raw.tool_calls : []) {
        const name = historyToolName(call?.function?.name)
        if (!name) continue
        names.add(name)
        if (call.id) toolNames.set(String(call.id), name)
      }
      const oldMarker = isEchoedToolMarker(text)
      const summary = names.size ? `[Previous tool use: ${[...names].join(", ")}]`
        : oldMarker ? "[Previous tool use]" : ""
      const rendered = [oldMarker ? "" : text, summary].filter(Boolean).join("\n")
      if (rendered) convo.push({ role: "assistant", content: rendered })
      continue
    }

    if (role === "tool") {
      if (!text.trim()) continue
      const label =
        historyToolName(raw?.name) || toolNames.get(String(raw?.tool_call_id || "")) || ""
      convo.push({
        role: "user",
        content: label
          ? `[Tool result for ${label}]:\n${text}`
          : `[Tool result]:\n${text}`
      })
      continue
    }

    if (role === "user" && text) {
      userStarts.push(convo.length)
      convo.push({ role: "user", content: text })
    }
  }

  const lastUser = convo.map((m) => m.role).lastIndexOf("user")
  if (lastUser < 0) return null

  const message = convo[lastUser].content
  let history = [...convo.slice(0, lastUser), ...convo.slice(lastUser + 1)]
  const userSeq = history.filter((m) => m.role === "user").length
  const bytes = (value) => Buffer.byteLength(value, "utf8")
  if (Number.isFinite(historyBytes) && bytes(JSON.stringify(history)) + bytes(message) + bytes(systemParts.join("\n\n")) > historyBytes) {
    // Keep recent user turns with their assistant/tool results. Older turns
    // are summarized locally as an omission count, not sent to another model.
    const keep = userStarts.at(-4) ?? 0
    if (keep > 0) {
      history = [{ role: "user", content: `[Earlier conversation: ${keep} historical messages omitted to fit the input budget.]` },
        ...convo.slice(keep, lastUser), ...convo.slice(lastUser + 1)]
    }
  }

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
        userSeq,
        title
      }
    }
  }

  return {
    message,
    history,
    userSeq,
    title
  }
}

// --- conversation sessions -------------------------------------------------

const INFINALL_BASE = "https://api.infinall.ai/api/v1"
const INFINALL_MAX_TRANSITIONS = 8
const INFINALL_CONVERSATION_TITLE = "OpenCode / Magpie"
const INFINALL_CONVERSATION_CACHE_SIZE = 128
const ECHO_BUFFER_LIMIT = 64 * 1024
const TOOL_FORMAT_REPAIR = [
  "The previous reply did not use the tool format. Do not repeat tool-history markers.",
  "If you still need a tool, use the final fenced need_tool JSON block with a declared tool.",
  "If no tool is needed and the request permits it, give the answer as ordinary text."
].join(" ")

const TEXT_FORMAT_REPAIR = "Do not repeat tool-history markers. No tools are available in this turn; answer the user in ordinary text without claiming to run a tool."

// These shapes are only retry signals, never a parser for executing calls.
function startsWithToolMarker(text) {
  return /^\[(?:Called\s|Previous tool use(?:[:\]]))/i.test(text.trimStart())
}

function isEchoedToolMarker(text) {
  const value = text.trim()
  return (/^\[Called\s+[a-zA-Z0-9_.:-]+\s*\(/i.test(value) && value.endsWith(")]")) ||
    /^\[Previous tool use(?::[^\]\r\n]*)?\]$/i.test(value)
}
const conversations = new WeakMap()

/**
 * Thrown by a turn function when the run produced NO answer at all and the
 * response has not been committed yet, so chat() can refresh once and retry.
 * `reason` is one of "idle-timeout" | "empty" | "run-error" | "no-run-id" |
 * "tool-format" (an unusable tool response).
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

// A reconnect asks for the same run from the beginning. The upstream has
// no documented byte cursor; discard only an exact replay of prior frames.
async function* runLines(initial, options, reopen) {
  let stream = initial
  let digest = createHash("sha256")
  let seen = 0
  for (let attempt = 0; ; attempt++) {
    const checkpoint = digest.copy().digest("hex")
    const previous = seen
    let replayed = 0
    const replay = createHash("sha256")
    try {
      for await (const line of sseLines(stream, options)) {
        if (!/^data:/.test(line)) continue
        const frame = JSON.stringify(line)
        if (attempt > 0 && replayed < previous) {
          replay.update(frame)
          if (++replayed === previous && replay.digest("hex") !== checkpoint) {
            throw Object.assign(new Error("Infinall run replay did not match the received frames"), { code: "STREAM_TRUNCATED" })
          }
          continue
        }
        seen++
        digest.update(frame)
        yield line
      }
      return
    } catch (error) {
      if (!reopen || !seen || attempt >= 3 || options.signal?.aborted || !(error instanceof TypeError) ||
        (attempt > 0 && replayed < previous)) {
        if (error instanceof TypeError && !options.signal?.aborted) {
          throw Object.assign(new Error("Infinall event connection failed"), { code: "STREAM_TRUNCATED" })
        }
        throw error
      }
    } finally {
      void stream?.cancel().catch(() => {})
    }
    // No retry for HTTP refusals, including 429 and 5xx.
    const response = await reopen().catch((error) => {
      if (options.signal?.aborted) throw error
      throw Object.assign(new Error("Infinall event reconnect failed"), { code: "STREAM_TRUNCATED" })
    })
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {})
      throw Object.assign(new Error("Infinall could not reopen the existing event stream"), { code: "STREAM_TRUNCATED", upstream: response })
    }
    stream = response.body
  }
}

/** Turn a local session key into an opaque, account-scoped wire UUID. */
export function infinallConversationId(account, session) {
  if (typeof account?.credential?.value !== "string" || !account.credential.value.trim() || !session) {
    throw new Error("Infinall needs a credential and session key for conversation routing.")
  }
  const base = normaliseBaseURL(account.opts?.apiBase || INFINALL_BASE, "Infinall")
  const accountKey = credentialIdentity("infinall", account.credential)
  const bytes = createHash("sha256").update(`infinall:conversation:v2\0${base}\0${accountKey}\0${session}`).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString("hex", 0, 16)
  return `conversation-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// The fallback keeps only a prefix length and rolling digest per chat. Do
// not fold in the model or system/tool instructions: those can change within
// a session. Real user, assistant and tool-result turns still delimit it.
function conversationChain(messages) {
  const chain = []
  let previous = ""
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role || "").toLowerCase()
    if (!["user", "assistant", "tool"].includes(role)) continue
    previous = createHash("sha256").update(JSON.stringify([
      previous, role, message.content, message.tool_calls, message.tool_call_id, message.name
    ])).digest("hex")
    chain.push(previous)
  }
  return chain
}

export function getInfinallConversation(account, session, messages) {
  let records = conversations.get(account)
  if (!records) conversations.set(account, records = new Map())

  let id
  let chain
  if (session) {
    id = infinallConversationId(account, `host:${session}`)
  } else {
    chain = conversationChain(messages)
    // Identical initial prompts can belong to different agents. Only a
    // strict extension of exactly one prior transcript identifies a chat.
    const matches = [...records.values()].filter((record) => record.prefix &&
      record.prefix.length < chain.length && chain[record.prefix.length - 1] === record.prefix.digest)
    id = matches.length === 1 ? matches[0].id : infinallConversationId(account, `inferred:${randomId()}`)
  }

  const record = records.get(id) ?? { id, state: "idle", turns: 0, transitions: [], inFlight: null }
  if (chain?.length) record.prefix = { length: chain.length, digest: chain.at(-1) }
  records.delete(id)
  records.set(id, record)
  if (records.size > INFINALL_CONVERSATION_CACHE_SIZE) records.delete(records.keys().next().value)
  return record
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

/** Redacted session diagnostics: no messages, credentials, or full ID. */
export function infinallConversationSnapshot(record) {
  if (!record) return null
  return {
    id: `…${shortConversationId(record.id)}`,
    state: record.state,
    turns: record.turns,
    inFlight: record.inFlight ? { ...record.inFlight } : null,
    transitions: record.transitions.map((transition) => ({ ...transition }))
  }
}

export const infinallAdapter = {
  conversationSessions: true,
  toolTurnReplayGuard: true,
  id: "infinall",
  label: "Infinall",
  sdk: "@ai-sdk/openai-compatible",

  // Bridge lane: the loader returns a translating fetch and chat requests
  // never leave this process in OpenAI shape.
  bridge: true,
  webSession: true,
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
    { id: "refresh-models", label: "Refresh the model catalogue" },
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
    apiBase: INFINALL_BASE,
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
      alias: "Claude Fable 5.2",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
      attachment: false
    },
    "claude-opus-5-5": {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5 (Infinall)",
      alias: "Claude Opus 5.5",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
      attachment: false
    },
    "gpt-6.2-astra": {
      id: "gpt-6.2-astra",
      name: "GPT-6.2 Astra (Infinall)",
      alias: "GPT-6.2 Astra",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    },
    "gpt-6.2-sol": {
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol (Infinall)",
      alias: "GPT-6.2 Sol",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    },
    "claude-sonnet-5-5": {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5 (Infinall)",
      alias: "Claude Sonnet 5.5",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
      attachment: false
    },
    "FW-GLM-5.3": {
      id: "FW-GLM-5.3",
      name: "GLM 5.3 (Infinall)",
      alias: "GLM 5.3",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    },
    "Kimi-K3.1-Pro": {
      id: "Kimi-K3.1-Pro",
      name: "Kimi K3.1 Pro (Infinall)",
      alias: "Kimi K3.1 Pro",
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
    const models = Object.create(null)
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue
      if (entry.locked === true) continue
      const id = typeof entry.id === "string" ? entry.id.trim() : ""
      if (!id || Object.hasOwn(models, id)) continue
      const name = (typeof entry.name === "string" && entry.name.trim()) || id
      models[id] = {
        id,
        alias: name.replace(/ \(Infinall\)$/i, ""),
        name: name.endsWith(" (Infinall)") ? name : `${name} (Infinall)`,
        limit: defaults.limit,
        tool_call: defaults.tool_call,
        reasoning: /^claude-/i.test(id),
        attachment: false
      }
    }
    return models
  },

  // Unlike an unknown response shape, an all-locked list is a valid
  // account answer. Do not replace it with seemingly selectable defaults.
  isAuthoritativeEmptyCatalogue(payload) {
    const list = Array.isArray(payload) ? payload : payload?.models
    return Array.isArray(list) && list.length > 0 && list.every(
      (entry) => typeof entry?.id === "string" && entry.id.trim() && entry.locked === true
    )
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
        void response.body?.cancel().catch(() => {})
        const status = response.status >= 400 ? response.status : 502
        const code = status === 401 || status === 403 ? "AUTH_ROTATED" : failureCodeForStatus(status)
        throw Object.assign(new Error(`Infinall token refresh failed (HTTP ${status}). ${PROTOCOL_ERROR_GUIDANCE[code] || "Check the account settings."}`), { status, code, upstream: response })
      }

      const payload = parseJsonSafe(await response.text().catch(() => ""))
      const accessToken = payload?.data?.accessToken
      if (typeof accessToken !== "string" || !accessToken.trim()) {
        throw Object.assign(new Error("Infinall token refresh: expected data.accessToken (string); see PROTOCOL-INFINALL.md §2."), { code: "PROTOCOL_DRIFT" })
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
        try { account.vault?.set(credential.value, rotated) } catch {}
        try { account.onRotate?.(rotated) } catch {}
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
    const repairInstruction = toolPrompt ? TOOL_FORMAT_REPAIR : TEXT_FORMAT_REPAIR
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
        error.message,
        error.upstream,
        error.code
      )
      return new Response(payload, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    let model = resolveCatalogueModel(account, requested, this.fallbackModels)
    if (model === undefined) {
      await ctx.ensureCatalogue?.()
      model = resolveCatalogueModel(account, requested, this.fallbackModels)
    }
    if (model === null) {
      const { status, body: payload, headers } = sseErrorResponse(400, "That Infinall model name is ambiguous. Use the exact model ID from the catalogue.")
      return new Response(payload, { status, headers })
    }
    // Unknown IDs can still go straight to Infinall, which decides access.
    // For known models always keep the provider's original spelling/case.
    const modelId = model?.id || requested

    const record = getInfinallConversation(account, ctx.conversationSession, body?.messages)
    const conversationId = record.id
    const turn = { startedAt: Date.now(), lastChunkAt: Date.now() }
    record.inFlight = turn
    recordInfinallTransition(record, "answering", "selected-conversation", turn.startedAt, ctx.log)

    // Parallel runs within a session use its remote ID. Only the latest turn owns the
    // displayed state; an older completion cannot clear a newer run.
    const ownsTurn = () => record.inFlight === turn
    const endTurn = (state, reason) => {
      if (!ownsTurn()) return
      record.inFlight = null
      recordInfinallTransition(record, state, reason, Date.now(), ctx.log)
    }
    let turnDone = false
    const progress = {
      conversationId,
      onChunk: () => { turn.lastChunkAt = Date.now() },
      onContext: (used) => {
        if (ownsTurn() && Number.isFinite(used) && used > 0) record.contextUsed = used
      },
      onStuck: (reason) => endTurn("stuck", reason),
      onDone: (outcome) => {
        if (turnDone) return
        turnDone = true
        if (outcome === "complete") record.turns += 1
        if (outcome !== "error") endTurn("idle", outcome === "complete" ? "answered" : "reverted")
      }
    }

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

    const configuredBytes = Number.isSafeInteger(opts.historyBudgetBytes) && opts.historyBudgetBytes >= 8192
      ? Math.min(opts.historyBudgetBytes, 4 * 1024 * 1024) : 1024 * 1024
    const contextLimit = model?.limit?.context || this.modelDefaults.limit.context
    const historyBytes = record.contextUsed > contextLimit * 0.8 ? Math.min(configuredBytes, Math.max(8192, contextLimit * 2)) : configuredBytes
    const sendChat = async (token, request, history) => {
      // ctx.fetch carries the caller's abort signal.
      const form = new FormData()
      form.append("message", request.message)
      // Never allocate a different conversation in chat or on retry.
      form.append("conversation_id", conversationId)
      form.append("model", modelId)
      form.append("history", history)
      form.append("doc_ids", "[]")
      form.append("user_seq", String(split.userSeq))
      form.append("brand_id", "")
      form.append("web_search", opts.webSearch === true ? "true" : "false")
      form.append("title", `${INFINALL_CONVERSATION_TITLE} · ${shortConversationId(conversationId)}`)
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

    const upstreamFailure = (response, phase) => {
      void response.body?.cancel().catch(() => {})
      const status = response.status >= 400 ? response.status : 502
      const code = failureCodeForStatus(status)
      const { body: payload, headers: errorHeaders } = sseErrorResponse(status,
        `Infinall ${phase} failed (HTTP ${status}). ${PROTOCOL_ERROR_GUIDANCE[code] || "Check the request."}`, response, code)
      return { response: new Response(payload, { status, headers: errorHeaders }), turnRan: false }
    }

    const attempt = async (repairToolFormat) => {
      // Do not send recent text partially. If the protected portion alone
      // exceeds the budget, let the caller split that message explicitly.
      const prompt = repairToolFormat ? [toolPrompt, repairInstruction].filter(Boolean).join("\n\n") : toolPrompt
      const request = splitMessages(body?.messages, prompt, historyBytes)
      const history = JSON.stringify(request.history)
      if (Buffer.byteLength(history) + Buffer.byteLength(request.message) > historyBytes) {
        const { status, body: payload, headers } = sseErrorResponse(413,
          "The system prompt and protected recent turns exceed the Infinall input budget. Shorten the recent content or raise historyBudgetBytes.", null, "CONTEXT_BUDGET_EXCEEDED")
        return { response: new Response(payload, { status, headers }), turnRan: false }
      }
      const response = await sendChat(access, request, history)
      if (response.status === 401 && account.state.get("access")?.token === access) account.state.delete("access")
      // Never replay a rejected POST. The next user request can exchange
      // the refresh credential, without silently re-submitting this turn.
      if (!response.ok) return upstreamFailure(response, "chat")

      const start = parseJsonSafe(await response.text().catch(() => ""))
      const runId = start?.run_id
      if (typeof runId !== "string" || !runId.trim()) {
        const { status, body: payload, headers } = sseErrorResponse(502,
          "Infinall chat: expected run_id (string); see PROTOCOL-INFINALL.md §3.", null, "PROTOCOL_DRIFT")
        return { response: new Response(payload, { status, headers }), turnRan: false }
      }

      const openEvents = () => (ctx.fetch || account.raw)(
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

      const events = await openEvents()
      if (!events.ok) return upstreamFailure(events, "event stream")

      const wantsTools = Array.isArray(body?.tools) && body.tools.length > 0
      const turnResponse = wantsTools
        ? await this.toolTurn(events.body, modelId, body.tools, account, {
            signal: ctx.signal,
            toolChoice: body.tool_choice,
            stream: body.stream === true,
            idleTimeoutMs,
            progress,
            reopen: openEvents,
            onToolCallsIssued: ctx.onToolCallsIssued
          })
        : await this.streamTurn(events.body, modelId, account, {
            signal: ctx.signal,
            idleTimeoutMs,
            progress,
            reopen: openEvents
          })
      return { response: turnResponse, turnRan: true }
    }

    // Exactly one refresh retry per request. The refresh re-sends the
    // SAME conversation and caller transcript; only a malformed tool reply
    // adds a fixed format reminder. A second failure never opens a new chat
    // or loops. No tool has been emitted before retrying.
    let refreshed = false
    let repairToolFormat = false
    for (;;) {
      try {
        const { response, turnRan } = await attempt(repairToolFormat)
        if (!turnRan) progress?.onDone?.("revert")
        return response
      } catch (error) {
        if (error?.code === "INFINALL_NO_ANSWER" && !refreshed) {
          if (ctx.signal?.aborted) {
            endTurn("idle", "aborted")
            throw ctx.signal.reason
          }
          refreshed = true
          repairToolFormat = error.reason === "tool-format"
          if (ownsTurn()) {
            recordInfinallTransition(record, "stuck", error.reason, Date.now(), ctx.log)
            recordInfinallTransition(record, "refreshing", "single-refresh-retry", Date.now(), ctx.log)
          }
          continue
        }
        if (error?.code === "INFINALL_NO_ANSWER") {
          endTurn("dead", `no-answer-after-refresh:${error.reason}`)
          const { status, body: payload } = sseErrorResponse(
            502,
            error.reason === "tool-format"
              ? "Infinall echoed tool history or returned an invalid tool response after one format retry. No tool call was sent. Retry in the same session or choose another model."
              : `Infinall chat produced no answer (${error.reason}) after one conversation refresh and retry. ` +
                `The conversation was kept — no new chat was opened. Try the request again using the same conversation.`,
            null, "STREAM_TRUNCATED"
          )
          return new Response(payload, {
            status,
            headers: { "content-type": "application/json" }
          })
        }
        if (error?.code === "STREAM_TRUNCATED") {
          endTurn("stuck", "stream-truncated")
          if (error.upstream?.status >= 400) return upstreamFailure(error.upstream, "event stream reconnect").response
          const { status, body: payload, headers } = sseErrorResponse(502, PROTOCOL_ERROR_GUIDANCE.STREAM_TRUNCATED, null, "STREAM_TRUNCATED")
          return new Response(payload, { status, headers })
        }
        // Any other failure: the thread itself is fine, so revert it to
        // idle (the next request can reuse it) and propagate as today.
        endTurn("idle", isInfinallAbort(error, ctx.signal) ? "aborted" : "error")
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
  async toolTurn(upstream, requestedModel, tools, accountRef = null, { signal, toolChoice, stream = false, idleTimeoutMs, progress, reopen, onToolCallsIssued } = {}) {
    let text = ""
    let routed = requestedModel
    let failure = ""
    let failureKind = "" // "run" (upstream error event) | "overflow" (local 1 MiB bound)
    let terminal = false
    const MAX_TOOL_TEXT_BYTES = 1024 * 1024

    try {
      for await (const line of runLines(upstream, { signal, idleTimeoutMs }, reopen)) {
        const event = parseInfinallEvent(line.replace(/^data:\s?/, ""))
        if (event.kind === "done") {
          terminal = true
          break
        }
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
          progress?.onContext?.(event.context)
          progress?.onChunk?.()
        } else if (event.kind === "error") {
          failure = event.message
          failureKind = "run"
          break
        }
      }
    } catch (error) {
      // The idle watchdog firing means the run went quiet: no answer.
      // Anything else (abort, network) propagates as today; chat()
      // reverts the conversation to idle for those.
      if (progress && isInfinallIdleTimeout(error)) {
        throw new InfinallNoAnswerError(
          startsWithToolMarker(text) ? "tool-format" : "idle-timeout",
          `Infinall run went quiet for ${idleTimeoutMs} ms with no chunk.`,
          progress.conversationId
        )
      }
      throw error
    } finally {
      // sseLines releases the reader lock but does not cancel on DONE.
      void upstream?.cancel().catch(() => {})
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

    if (progress && !terminal && text.trim()) {
      progress.onStuck?.("stream-truncated")
      const { status, body, headers } = sseErrorResponse(502, PROTOCOL_ERROR_GUIDANCE.STREAM_TRUNCATED, null, "STREAM_TRUNCATED")
      return new Response(body, { status, headers })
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
    if (!calls.length && (error === "tool-required" || error === "tool-format" || isEchoedToolMarker(text))) {
      throw new InfinallNoAnswerError("tool-format", "Infinall did not return a valid tool response.", progress?.conversationId)
    }
    const toolCalls = toolCallPayload(calls)
    const content = toolCalls.length ? preamble || null : text
    const finish = toolCalls.length ? "tool_calls" : "stop"
    progress?.onDone?.("complete")

    if (stream) {
      // Tool calls must be validated in full first, but the wire format
      // still has to honor stream:true, even for a plain-text answer.
      const writer = openAiSseWriter()
      writer.setModel(routed)
      const frames = [writer.chunk({ role: "assistant" })]
      if (content) frames.push(writer.chunk({ content }))
      if (toolCalls.length) {
        frames.push(writer.chunk({ tool_calls: toolCalls.map((call, index) => ({ index, ...call })) }))
      }
      frames.push(writer.chunk({}, finish), writer.done())
      const response = new Response(frames.join(""), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" }
      })
      if (toolCalls.length) onToolCallsIssued?.()
      return response
    }

    const id = `chatcmpl-${randomId().replace(/-/g, "").slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)

    const payload = {
      id,
      object: "chat.completion",
      created,
      model: routed,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
          finish_reason: finish
        }
      ]
    }
    const response = new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json" }
    })
    if (toolCalls.length) onToolCallsIssued?.()
    return response
  },

  // Streams the run's text events through as OpenAI chunks.
  //
  // A quota refusal can arrive as a perfectly normal 200 stream, so the turn
  // is read up to the point where the text can no longer be a canned notice
  // before any header is committed. A refusal then becomes a real 429 that
  // magpie can rest the account on; a genuine reply starts streaming at that
  // same moment, so a real answer is not buffered to the end.
  async streamTurn(upstream, requestedModel, accountRef = null, { signal, idleTimeoutMs, progress, reopen } = {}) {
    const writer = openAiSseWriter()
    writer.setModel(requestedModel)
    let routed = requestedModel

    // Phase 1: read until the verdict is in.
    let pending = ""
    let verdict = null // "prose" | "quota"
    let failure = ""
    let upstreamDone = false
    let terminal = false
    let unrecognizedFrame = false
    const iterator = runLines(upstream, { signal, idleTimeoutMs }, reopen)[Symbol.asyncIterator]()

    const readOne = async () => {
      const step = await iterator.next()
      if (step.done) {
        upstreamDone = true
        return null
      }
      // Any event proves the stream is alive: the stuck detector watches
      // this clock (see noteInfinallChunk).
      progress?.onChunk?.()
      const line = String(step.value)
      const event = parseInfinallEvent(line.replace(/^data:\s?/, ""))
      if (event.kind === "done") terminal = true
      if (event.kind === "ignore" && /^data:\s*\S/.test(line)) unrecognizedFrame = true
      return event
    }

    // Close the upstream iterator before throwing out of phase 1: leaving
    // it suspended would leave its idle timer armed and its reader locked.
    const closeUpstream = async () => {
      try {
        await iterator.return?.()
      } catch {
        // Already finished.
      }
      // sseLines releases its lock on an early exit but doesn't cancel.
      await upstream?.cancel().catch(() => {})
    }

    try {
      while (!verdict) {
        const event = await readOne()
        if (!event) break
        if (event.kind === "done") {
          upstreamDone = true
          break
        }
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
          progress?.onContext?.(event.context)
          continue
        }
        if (event.kind !== "text") continue

        pending += event.text
        if (progress && startsWithToolMarker(pending)) {
          // Do not commit a marker as prose after the usual 160 chars.
          // Give it time to terminate, but keep the buffer bounded.
          if (pending.length > ECHO_BUFFER_LIMIT) {
            await closeUpstream()
            throw new InfinallNoAnswerError("tool-format", "Infinall returned an oversized tool-history marker.", progress.conversationId)
          }
          continue
        }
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
      if (error?.code === "INFINALL_NO_ANSWER" || (error?.code === "STREAM_TRUNCATED" && error.upstream?.status >= 400)) throw error
      // The idle watchdog firing means the run went quiet: no answer.
      // Anything else (abort, network, bounds) keeps today's path — an
      // error frame in the stream — and the conversation reverts to idle.
      if (progress && isInfinallIdleTimeout(error)) {
        await closeUpstream()
        throw new InfinallNoAnswerError(
          startsWithToolMarker(pending) ? "tool-format" : "idle-timeout",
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
    if (progress && !terminal && !verdict && !failure && !pending && unrecognizedFrame) {
      await closeUpstream()
      progress.onStuck?.("protocol-drift")
      const { status, body, headers } = sseErrorResponse(502,
        "Infinall events: expected a recognized data frame; see PROTOCOL-INFINALL.md §4.", null, "PROTOCOL_DRIFT")
      return new Response(body, { status, headers })
    }
    if (progress && !verdict && !failure && pending === "") {
      await closeUpstream()
      throw new InfinallNoAnswerError(
        "empty",
        "Infinall run ended without any text.",
        progress.conversationId
      )
    }

    if (progress && !verdict && !failure && isEchoedToolMarker(pending)) {
      await closeUpstream()
      throw new InfinallNoAnswerError("tool-format", "Infinall echoed a prior tool-history marker.", progress.conversationId)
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
      await closeUpstream()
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
          while (!upstreamDone && !failure) {
            const event = await readOne()
            if (!event) break
            if (event.kind === "done") break
            if (event.kind === "text") push(writer.chunk({ content: event.text }))
            else if (event.kind === "model") {
              routed = event.model
              writer.setModel(routed)
            } else if (event.kind === "context") {
              recordContext(accountRef, event.context)
              progress?.onContext?.(event.context)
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
        } finally {
          await closeUpstream()
        }

        if (progress && !terminal && !failure) {
          failure = "missing terminal event"
          progress.onStuck?.("stream-truncated")
        }
        if (failure) {
          push(
            `data: ${JSON.stringify({
              error: { message: PROTOCOL_ERROR_GUIDANCE.STREAM_TRUNCATED, type: "upstream_error", code: "STREAM_TRUNCATED" }
            })}\n\n`
          )
        }
        if (!failure) push(writer.chunk({}, "stop"))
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
    return auth.type === "oauth" ? { ...auth, refresh: rotated } : { ...auth, key: rotated, type: "api" }
  }
}
