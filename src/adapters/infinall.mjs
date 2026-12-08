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
      form.append("conversation_id", `conversation-${randomId()}`)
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
      return new Response(payload, { status, headers: errorHeaders })
    }

    const start = parseJsonSafe(await response.text().catch(() => ""))
    const runId = String(start?.run_id || "")
    if (!runId) {
      const { status, body: payload } = sseErrorResponse(
        502,
        "Infinall chat answered without a run_id."
      )
      return new Response(payload, {
        status,
        headers: { "content-type": "application/json" }
      })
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
      return new Response(payload, { status, headers: errorHeaders })
    }

    const wantsTools = Array.isArray(body?.tools) && body.tools.length > 0
    if (wantsTools) {
      return this.toolTurn(events.body, requested, body.tools, account, { signal: ctx.signal, toolChoice: body.tool_choice, idleTimeoutMs })
    }
    return this.streamTurn(events.body, requested, account, { signal: ctx.signal, idleTimeoutMs })
  },

  // Full transcript collected, parsed for the need_tool convention, and
  // either emitted as tool_calls or as a plain reply.
  //
  // The whole turn is buffered here by design (a tool call is only valid
  // once the model has finished writing it), so the buffer is capped: a
  // runaway turn fails with a clear error instead of growing without bound.
  async toolTurn(upstream, requestedModel, tools, accountRef = null, { signal, toolChoice, idleTimeoutMs } = {}) {
    let text = ""
    let routed = requestedModel
    let failure = ""
    const MAX_TOOL_TEXT_BYTES = 1024 * 1024

    for await (const line of sseLines(upstream, { signal, idleTimeoutMs })) {
      const event = parseInfinallEvent(line.replace(/^data:\s?/, ""))
      if (event.kind === "done") break
      if (event.kind === "text") {
        text += event.text
        if (text.length > MAX_TOOL_TEXT_BYTES) {
          failure = "Infinall turn exceeded the 1 MiB tool-turn buffer"
          break
        }
      } else if (event.kind === "model") routed = event.model
      else if (event.kind === "context") recordContext(accountRef, event.context)
      else if (event.kind === "error") failure = event.message
    }

    if (failure) {
      const { status, body } = sseErrorResponse(502, `Infinall run error: ${failure}`)
      return new Response(body, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    const { calls, preamble, error } = parseToolCalls(text, tools, { toolChoice })
    if (error === "tool-required") {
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
  async streamTurn(upstream, requestedModel, accountRef = null, { signal, idleTimeoutMs } = {}) {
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
      return parseInfinallEvent(String(step.value).replace(/^data:\s?/, ""))
    }

    try {
      while (!verdict) {
        const event = await readOne()
        if (!event) break
        if (event.kind === "done") break
        if (event.kind === "error") {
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
      failure = error?.message || "Infinall stream failed"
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
            } else if (event.kind === "error") failure = event.message
          }
        } catch (error) {
          failure = error?.message || "Infinall stream failed"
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
