// src/adapters/arena.mjs — the arena.ai (LMArena) Direct Chat web lane.
//
// Arena's web app speaks a Next.js internal API in front of Supabase Auth.
// The whole protocol the bridge uses is the one the browser uses:
//
//   login    POST /nextjs-api/sign-in/email   {email, password}   -> cookies
//   session  cookie arena-auth-prod-v1        "base64-" + urlsafe b64 of
//            {access_token, refresh_token, expires_at}; chunks .0/.1/.2 at
//            3180 bytes when the session is long
//   refresh  POST {supabase-iss}/token?grant_type=refresh_token  (apikey =
//            anon key), or a GET / on the origin and reading Set-Cookie
//   models   GET  /nextjs-api/model-catalog   UUID ids + publicName
//   chat     POST /nextjs-api/stream/create-evaluation            (new conv)
//            POST /nextjs-api/stream/post-to-evaluation/{convId} (follow-up)
//            body: {id, mode:"direct-battle", modelAId, userMessageId,
//                   modelAMessageId, userMessage:{content,…}, modality,
//                   recaptchaV3Token}  as Content-Type text/plain
//   stream   a0:"text" ag:"thinking" a2/ak media ac citations a3 error
//            ad:{"finishReason":…}
//
// Arena keeps the transcript server-side per conversation, so the bridge
// reuses a conversation when the incoming messages are a strict append of
// what it already sent (hash-chain match) and folds system + older history
// into the prompt when a fresh conversation is needed.
//
// The reCAPTCHA v3 token (action chat_submit, ~115 s lifetime) is minted by
// arena.ai in a real logged-in browser. The bridge never solves challenges:
// it consumes a user-supplied token from the `set-recaptcha-token` action
// or `recaptchaToken` option, and fails before sending a live chat without one.

import { resolveCatalogueModel } from "../core/models.mjs"
import { isLoopback } from "../core/url.mjs"
import {
  ARENA_COOKIE,
  arenaSessionExpiresAt,
  buildArenaCookieHeader,
  decodeArenaSession,
  isArenaSessionUsable,
  looksLikeEmailCredentials,
  normaliseArenaAuthInput,
  parseJsonSafe,
  supabaseAuthBase,
  arenaRefreshTokenOf,
  encodeArenaSession
} from "../core/session.mjs"
import { jwtPayload } from "../core/session.mjs"
import { parseArenaLine, sseLines, sseErrorResponse } from "../core/sse.mjs"
import { fingerprint } from "../core/cache.mjs"
import { uuid7, randomId } from "../core/uuid7.mjs"
import { countNonTextParts } from "./infinall.mjs"
import { resolveCredential } from "../core/vault.mjs"
import { classify, asRateLimit } from "../core/quota.mjs"
import { fetchWithRedirects } from "../core/http.mjs"
import { failureCodeForStatus } from "../core/errors.mjs"
import { isLoginOrChallengePage } from "../auth/validate.mjs"
import { browserAuthorize, handleAuthAction } from "../auth/host.mjs"
import { openBrowser } from "../auth/browser.mjs"

const RECAPTCHA_TTL_MS = 110_000
const ARENA_BROWSER_URL = "https://arena.ai/"
const CHAT_ARENAS = new Set(["text", "vision", "document"])
const MODE_SECTIONS = new Map([
  ["code", "coding"], ["coding", "coding"],
  ["agent", "agent"], ["agent-mode", "agent"], ["coding-agent", "agent"], ["agentic-coding", "agent"]
])

function arenaCatalogueRows(payload) {
  return Array.isArray(payload) ? payload
    : Array.isArray(payload?.models) ? payload.models
      : Array.isArray(payload?.data) ? payload.data : []
}

function arenaSection(section) {
  return typeof section?.arena === "string" ? section.arena.trim().toLowerCase().replace(/[ _]+/g, "-") : ""
}

function arenaEntryId(entry) {
  return [entry?.id, entry?.uuid].find((value) => typeof value === "string" && value.trim())?.trim()
}

function modelScope(opts) {
  return opts.arenaModelScope === "coding" || opts.arenaModelScope === "agent" ? opts.arenaModelScope : "chat"
}

function arenaChatError(message, status = 428) {
  const code = status === 428 ? "CAPTCHA_REQUIRED" : status === 401 ? "AUTH_EXPIRED" : undefined
  const { body, headers } = sseErrorResponse(status, message, null, code)
  return new Response(body, { status, headers })
}

export async function openArenaVerificationBrowser(open = openBrowser) {
  try {
    await open(ARENA_BROWSER_URL)
    return {
      ok: true,
      url: ARENA_BROWSER_URL,
      message: `Browser launch requested. If no tab appears, open ${ARENA_BROWSER_URL}. Sign in and complete verification there. This does not verify Magpie requests.`
    }
  } catch {
    return {
      ok: false,
      url: ARENA_BROWSER_URL,
      message: `Could not open the browser automatically. Open ${ARENA_BROWSER_URL} to verify and test directly.`
    }
  }
}

const CONVERSATION_LIMIT = 100
const CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_FOLD_BUDGET = 24_000
const ANON_KEY_MAX = 2000

export function hashChain(messages, model) {
  const hashes = []
  let acc = fingerprint(`arena:${model}`)
  for (const message of Array.isArray(messages) ? messages : []) {
    acc = fingerprint(`${acc}|${message?.role}|${JSON.stringify(message?.content ?? "")}`)
    hashes.push(acc)
  }
  return hashes
}

function flattenContent(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

// Folds system prompt + older turns into one transcript so a fresh Arena
// conversation still receives the context it needs. Oldest lines are cut
// first when the budget is exceeded.
export function foldPrompt(messages, { budget = DEFAULT_FOLD_BUDGET } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const system = []
  const convo = []
  for (const raw of list) {
    const role = String(raw?.role || "").toLowerCase()
    const text = flattenContent(raw?.content)
    if (!text.trim()) continue
    if (role === "system" || role === "developer") system.push(text)
    else if (role === "user") convo.push(`User: ${text}`)
    else if (role === "assistant") convo.push(`Assistant: ${text}`)
    else if (role === "tool") convo.push(`[Tool result]: ${text}`)
  }

  const current = convo.length ? convo[convo.length - 1] : ""
  const older = convo.slice(0, -1)

  // Drop the oldest lines until the fold fits. When even one line is too big,
  // say so instead of quietly returning the whole transcript: the previous
  // version fell back to older.join() with an empty list, so a tight budget
  // produced a prompt over the limit (measured 1561 chars for a 100 budget),
  // and upstream rejected the turn outright.
  let transcript = ""
  let clipped = 0
  const lines = [...older]
  while (lines.length) {
    const candidate = lines.join("\n\n")
    if (candidate.length + system.join("\n").length + current.length <= budget) {
      transcript = candidate
      break
    }
    lines.shift()
    clipped += 1
  }

  const parts = []
  if (system.length) parts.push(system.join("\n\n"))
  if (transcript) {
    parts.push(
      (clipped > 0 ? `[${clipped} earlier message(s) were too long to include]\n\n` : "") +
        "Earlier conversation:\n\n" +
        transcript
    )
  } else if (older.length) {
    // Nothing older fits. The newest user turn is never dropped, because that
    // is the actual question; everything else is elided with a note.
    parts.push(
      `[${older.length} earlier message(s) omitted: they exceed the ${budget}-character history budget]`
    )
  }
  if (current) parts.push(current)
  return parts.join("\n\n")
}

export function pickConversation(store, hashes) {
  const now = Date.now()
  let best = null
  for (const [key, entry] of store) {
    if (now - entry.at > CONVERSATION_TTL_MS) {
      store.delete(key)
      continue
    }
    const stored = entry.hashes
    if (!stored.length) continue

    // A follow-up is the stored history plus at most one assistant reply and
    // one new user turn. Anything longer is a history this thread did not
    // produce.
    //
    // Accepting any strict prefix is what produced the cross-account bug: an
    // account that sat out a turn comes back to a history like
    //   [q1, a1, q2_from_B, a2_from_B, q3]
    // whose first messages still match its own old thread [q1], so it would
    // continue a conversation that has never seen what the other account
    // said, and silently drop a turn.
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
    if (match && (!best || stored.length > best.hashes.length)) {
      best = entry
    }
  }
  if (store.size > CONVERSATION_LIMIT) {
    while (store.size > CONVERSATION_LIMIT) {
      store.delete(store.keys().next().value)
    }
  }
  return best
}

function rememberConversation(store, hashes, conversationId) {
  store.set(hashes[hashes.length - 1] || randomId(), {
    hashes: [...hashes],
    conversationId,
    at: Date.now()
  })
  while (store.size > CONVERSATION_LIMIT) {
    store.delete(store.keys().next().value)
  }
}

// Joins the arena-auth-prod-v1 session out of a Set-Cookie header: the
// plain cookie, or the chunked .0/.1/.2 values in index order. Used only
// by the sign-in probe, which reads the session the email sign-in sets.
function sessionFromSetCookie(header) {
  const chunks = new Map()
  let plain = ""
  for (const part of String(header || "").split(/,(?=[^;]+?=)/)) {
    const pair = part.trim().split(";", 1)[0]
    const eq = pair.indexOf("=")
    if (eq < 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (name === ARENA_COOKIE) plain = value
    else if (name.startsWith(`${ARENA_COOKIE}.`)) {
      const index = Number(name.slice(ARENA_COOKIE.length + 1))
      if (Number.isInteger(index)) chunks.set(index, value)
    }
  }
  if (chunks.size) {
    return [...chunks.keys()]
      .sort((a, b) => a - b)
      .map((index) => chunks.get(index))
      .join("")
  }
  return plain
}

export const arenaAdapter = {
  id: "arena",
  label: "Arena",
  sdk: "@ai-sdk/openai-compatible",

  bridge: true,
  webSession: true,

  // The legacy website bridge allows one loaded account per host instance.
  allowMultiAccount: false,
  minTokenLength: 10,

  notice:
    "Personal-use bridge to your own arena.ai account, speaking the same " +
    "protocol as the web app. Conversations may be disclosed to AI " +
    "providers or publicly — never send private code, credentials or " +
    "sensitive data. The protocol is not a published API and can change " +
    "at any time.",

  actions: [
    { id: "diagnose", label: "Run a self-test" },
    { id: "refresh-usage", label: "Read usage again" },
    { id: "refresh-models", label: "Refresh the model catalogue" },
    { id: "arena-mode-models", label: "List Arena Coding and Agent models" },
    { id: "arena-chat-readiness", label: "Check Arena readiness without sending a chat" },
    { id: "arena-open-browser", label: "Open Arena to verify or test in the browser" },
    {
      id: "set-recaptcha-token",
      label: "Push a fresh reCAPTCHA token from your browser"
    },
    { id: "refresh-session", label: "Refresh the Arena session now" },
    { id: "browser-sign-in", label: "Sign in in your browser" },
    { id: "sign-in-status", label: "Show sign-in status" }
  ],

  // Provider actions the registry does not handle itself (browser
  // sign-in, sign-in status) are answered by the shared auth host.
  async action(name, ctx) {
    if (name === "arena-open-browser") return openArenaVerificationBrowser()
    return handleAuthAction(name, { adapter: arenaAdapter, ...ctx })
  },

  defaults: {
    apiBase: "https://arena.ai",
    modelsPath: "/nextjs-api/model-catalog",
    usagePath: "",
    checkinPath: "",
    oauthTokenPath: "",
    chatPath: "/chat/completions",
    timeoutMs: 180_000,
    metaTimeoutMs: 20_000,
    maxRetries: 1,
    modelsTtlMs: 900_000,
    usageTtlMs: 60_000,
    historyFoldBudget: DEFAULT_FOLD_BUDGET,
    arenaModelScope: "chat",
    recaptchaToken: "",
    allowMissingRecaptcha: false,
    supabaseAnonKey: "",
    cfClearance: "",
    cfBm: "",
    cfuvid: "",
    provisionalUserId: "",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  },

  // attachment stays false: this lane sends userMessage.experimental_attachments
  // as an empty array and has no upload path, so a file or image part in the
  // request would be dropped silently. Advertising true made hosts offer the
  // user an attachment control that quietly lost the data.
  modelDefaults: {
    limit: { context: 256_000, output: 16_000 },
    tool_call: false,
    reasoning: false,
    attachment: false
  },

  // A placeholder that resolves to the account's first chat model at
  // request time; real ids come from the live catalogue.
  //
  // The 18 real entries are the chat-arena models from the Bridge's saved
  // catalogue (lmarena-bridge models.json, snapshot 2026-12-02): the 8
  // ranked chat models (chat rank 2–139) plus the 10 unranked chat-section
  // models (rank null / vision-document-only, all text-capable). The other
  // ~99 entries in that snapshot are image/video/search specialists with
  // no chat presence and are deliberately NOT here — a chat completion
  // against them can only fail. Keys are the model UUIDs (what the site
  // routes by); `name` is the display name and `alias` the publicName, so
  // a request by either resolves. This is a safety net only: the live
  // catalogue (fixed parser) refreshes it, and models added after the
  // snapshot date are NOT in this list.
  fallbackModels: {
    "arena-direct": {
      id: "arena-direct",
      name: "Arena Direct Chat (auto pick)",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a141d8-c8f9-710a-bdf4-983605ae330c": {
      id: "01a141d8-c8f9-710a-bdf4-983605ae330c",
      name: "gemini-4-argon-high",
      alias: "gemini-4-argon-high",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "01a0681c-b561-76b6-b338-a44ff0cff460": {
      id: "01a0681c-b561-76b6-b338-a44ff0cff460",
      name: "gemini-3.8-flash-high",
      alias: "gemini-3.8-flash-high",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "01a0dc86-c4b7-7c3e-812f-891aba9574d1": {
      id: "01a0dc86-c4b7-7c3e-812f-891aba9574d1",
      name: "mimo-v2.6-pro",
      alias: "mimo-v2.6-pro",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a03a3b-64e3-790c-bdba-bd0e1c04b0f5": {
      id: "01a03a3b-64e3-790c-bdba-bd0e1c04b0f5",
      name: "glm-5.3-flash",
      alias: "anonymous-0825",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a0c5d1-9000-71c6-9c2c-b1b958c71006": {
      id: "01a0c5d1-9000-71c6-9c2c-b1b958c71006",
      name: "mimo-v2.6-flash",
      alias: "mimo-v2.6-flash",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a0ca93-91d0-7bb4-843e-02dc64ca64f6": {
      id: "01a0ca93-91d0-7bb4-843e-02dc64ca64f6",
      name: "gpt-6-luna-max",
      alias: "gpt-6-luna-max",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a01326-36b7-7b0d-8af1-ccba21cf001f": {
      id: "01a01326-36b7-7b0d-8af1-ccba21cf001f",
      name: "qwen3.8-27b",
      alias: "qwen3.8-27b",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a117ba-842b-76c6-bffb-9ca7bc4a6e45": {
      id: "01a117ba-842b-76c6-bffb-9ca7bc4a6e45",
      name: "claude-haiku-5.5-high",
      alias: "claude-haiku-5.5-high",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "01a0e982-1984-7919-9dec-0fef46824d29": {
      id: "01a0e982-1984-7919-9dec-0fef46824d29",
      name: "claude-sonnet-5-5-high",
      alias: "claude-sonnet-5-5-high",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "01a14c4a-9269-761f-843d-f047a26d1d6c": {
      id: "01a14c4a-9269-761f-843d-f047a26d1d6c",
      name: "deepseek-v4.1-flash-high",
      alias: "deepseek-v4.1-flash-high",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "01a14ae7-0d76-74af-80ac-33cf2b2322aa": {
      id: "01a14ae7-0d76-74af-80ac-33cf2b2322aa",
      name: "deepseek-v4.1-flash-max",
      alias: "deepseek-v4.1-flash-max",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a17964-d631-70ad-99d5-54f60ed1b6cd": {
      id: "01a17964-d631-70ad-99d5-54f60ed1b6cd",
      name: "gpt-6.1-terra-low",
      alias: "gpt-6.1-terra-low",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "019ff69d-0234-7d00-a218-8fefcc9b7a9d": {
      id: "019ff69d-0234-7d00-a218-8fefcc9b7a9d",
      name: "grok-4.6-medium",
      alias: "grok-4.6",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "019f722d-f655-7a00-8eb3-24d9be72a104": {
      id: "019f722d-f655-7a00-8eb3-24d9be72a104",
      name: "inkling-medium",
      alias: "inkling-medium",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    },
    "019f7cb6-9dc5-70ef-aadb-e1287c3384e3": {
      id: "019f7cb6-9dc5-70ef-aadb-e1287c3384e3",
      name: "kimi-k3",
      alias: "kimi-k3",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "019b24bb-5caf-71c3-b854-37d0c7086f21": {
      id: "019b24bb-5caf-71c3-b854-37d0c7086f21",
      name: "Max",
      alias: "Max",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a1c1ad-c7fd-71bb-ae40-b95422e61018": {
      id: "01a1c1ad-c7fd-71bb-ae40-b95422e61018",
      name: "muse-ember-max",
      alias: "muse-ember-max",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: false,
      attachment: false
    },
    "01a063c1-adb1-73e2-9c02-10b6e7cfb1eb": {
      id: "01a063c1-adb1-73e2-9c02-10b6e7cfb1eb",
      name: "muse-spark-1.3-xhigh",
      alias: "muse-spark-1.3-xhigh",
      limit: { context: 256_000, output: 16_000 },
      tool_call: false,
      reasoning: true,
      attachment: false
    }
  },

  // --- two-mode sign-in ---------------------------------------------------
  //
  // What the orchestrator may try, in order. Arena has no sanctioned
  // OAuth (no authorize/token endpoint) and no browser-readable mint
  // endpoint: the session lives in the arena-auth-prod-v1 cookie, which
  // is httpOnly, so browser JavaScript cannot read it — and there is no
  // endpoint the site's own client calls that returns the session as
  // JSON. A browser sign-in therefore cannot capture the credential, and
  // this adapter declares only the manual paths. The orchestrator falls
  // back to manual paste with a precise explanation; it never pretends a
  // capture will arrive. Email:password is the one browser-free
  // alternative: it signs in over the API and mints a session.
  auth: {
    strategies: ["manual-paste", "env-file"],
    loginUrl: "https://arena.ai/",
    probeUrl: "https://arena.ai/nextjs-api/model-catalog",
    cookieNames: ["arena-auth-prod-v1", "arena-auth-prod-v1.0", "arena-auth-prod-v1.1"],
    headerNames: ["arena-auth-prod-v1"],
    successMatcher: "models",
    challengeMatcher: "just a moment|cloudflare|captcha|verify you are human"
  },

  methods(opts) {
    return [
      {
        // The browser method is first: the host offers it as the default
        // and keeps the paste method as the fallback. For Arena the
        // browser method fails fast with the httpOnly explanation (the
        // session cannot be captured), so the user is routed to paste.
        type: "oauth",
        label:
          "Sign in in your browser — the plugin opens the login page and " +
          "receives the session automatically (no copy-paste)",
        authorize: () =>
          browserAuthorize(arenaAdapter, {
            vaultPath: opts?.vaultPath,
            vaultEnabled: opts?.vault !== false
          })
      },
      {
        type: "api",
        label:
          "Arena email login — paste `email:password` — or paste the " +
          "arena-auth-prod-v1 cookie (any format: raw value, Cookie " +
          "header, chunked .0/.1, JSON export)",
        placeholder: "you@example.com:password   |   base64-…   |   arena-auth-prod-v1.0=…; …"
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

    const credentials = looksLikeEmailCredentials(text)
    if (credentials) return { kind: "email", value: text, ...credentials }

    const cookie = normaliseArenaAuthInput(text)
    if (cookie) return { kind: "cookie", value: cookie }
    return null
  },

  /**
   * probeCredential(credential, { fetch }) -> { ok, credential? } |
   *   { ok: false, kind: "auth" | "challenge" | "error" }
   *
   * One lightweight request that proves the credential authenticates.
   * A cookie credential is proven by GET /nextjs-api/model-catalog with
   * the session cookie — the catalogue requires a session. An email
   * credential is proven by signing in at /nextjs-api/sign-in/email and
   * reading the session cookie the response sets (chunked .0/.1/.2 are
   * joined in order); the probe returns the minted session, so the
   * orchestrator persists the cookie, not the password.
   *
   * @param {import("../core/types.mjs").AuthCredential} credential
   * @param {{ fetch?: function(string, object): Promise<unknown> }} [deps]
   */
  async probeCredential(credential, { fetch: fetchFn = globalThis.fetch } = {}) {
    if (!credential || typeof credential.value !== "string" || !credential.value) {
      return { ok: false, kind: "auth" }
    }
    const userAgent =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    if (credential.kind === "email") {
      if (!credential.email || !credential.password) return { ok: false, kind: "auth" }
      let response
      try {
        response = await fetchWithRedirects(fetchFn, "https://arena.ai/nextjs-api/sign-in/email", {
          method: "POST",
          headers: {
            accept: "*/*",
            "content-type": "application/json",
            "user-agent": userAgent,
            origin: "https://arena.ai",
            referer: "https://arena.ai/"
          },
          body: JSON.stringify({ email: credential.email, password: credential.password, shouldLinkHistory: true })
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
      const payload = parseJsonSafe(bodyText)
      if (!response.ok || !payload?.success) {
        if (payload?.requiresVerification) return { ok: false, kind: "challenge" }
        return { ok: false, kind: "auth" }
      }
      const session = sessionFromSetCookie(response.headers.get("set-cookie") || "")
      if (!session) return { ok: false, kind: "error" }
      return { ok: true, credential: { kind: "cookie", value: session } }
    }
    if (credential.kind !== "cookie") return { ok: false, kind: "auth" }
    let response
    try {
      response = await fetchWithRedirects(fetchFn, this.auth.probeUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": userAgent,
          origin: "https://arena.ai",
          referer: "https://arena.ai/?mode=direct",
          cookie: buildArenaCookieHeader({ arenaAuth: credential.value })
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
    return { ok: true, credential }
  },

  // --- session lifecycle --------------------------------------------------

  cookieFor(account, sessionValue) {
    return buildArenaCookieHeader({
      arenaAuth: sessionValue,
      cfClearance: account.state.get("cfClearance") || account.opts.cfClearance,
      cfBm: account.state.get("cfBm") || account.opts.cfBm,
      cfuvid: account.state.get("cfuvid") || account.opts.cfuvid,
      provisionalUserId:
        account.state.get("provisionalUserId") || account.opts.provisionalUserId
    })
  },

  headers(account, sessionValue, extra = {}) {
    return {
      "user-agent": account.userAgent,
      origin: account.opts.apiBase,
      referer: `${account.opts.apiBase}/?mode=direct`,
      cookie: this.cookieFor(account, sessionValue),
      ...extra
    }
  },

  captureCookies(account, response) {
    const setCookie = response.headers.get("set-cookie") || ""
    if (!setCookie) return
    for (const part of setCookie.split(/,(?=[^;]+?=)/)) {
      const pair = part.trim().split(";", 1)[0]
      const eq = pair.indexOf("=")
      if (eq < 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (!value) continue
      if (name === ARENA_COOKIE) account.state.set("cookie", value)
      else if (name.startsWith(`${ARENA_COOKIE}.`)) {
        const suffix = name.slice(ARENA_COOKIE.length + 1)
        if (/^\d+$/.test(suffix)) {
          const chunks = account.state.get("chunks") || new Map()
          chunks.set(Number(suffix), value)
          account.state.set("chunks", chunks)
        }
      } else if (name === "cf_clearance") account.state.set("cfClearance", value)
      else if (name === "__cf_bm") account.state.set("cfBm", value)
      else if (name === "_cfuvid") account.state.set("cfuvid", value)
      else if (name === "provisional_user_id") account.state.set("provisionalUserId", value)
    }
  },

  // Joins chunked values captured via Set-Cookie into one session, falling
  // back to the unsplit cookie and finally the pasted credential.
  sessionValue(account) {
    const state = account.state
    const chunks = state.get("chunks")
    if (chunks && chunks.size) {
      return [...chunks.keys()]
        .sort((a, b) => a - b)
        .map((index) => chunks.get(index))
        .join("")
    }
    const cookie = state.get("cookie")
    if (cookie) return cookie
    if (account.credential.kind === "cookie") return account.credential.value
    return ""
  },

  async signInWithEmail(account) {
    const { email, password } = account.credential
    const response = await account.raw("/nextjs-api/sign-in/email", {
      method: "POST",
      headers: {
        accept: "*/*",
        "content-type": "application/json",
        "user-agent": account.userAgent,
        origin: account.opts.apiBase,
        referer: `${account.opts.apiBase}/`
      },
      body: JSON.stringify({ email, password, shouldLinkHistory: true })
    })

    const bodyText = await response.text().catch(() => "")
    const payload = parseJsonSafe(bodyText)
    const isChallenge =
      response.status === 403 || /just a moment|cloudflare/i.test(bodyText)

    if (isChallenge) {
      throw new Error(
        "Arena sign-in hit a Cloudflare challenge from this network. " +
          "Sign in once at https://arena.ai in your browser and paste the " +
          "arena-auth-prod-v1 cookie instead (chunked .0/.1 values are fine)."
      )
    }

    if (!response.ok || !payload?.success) {
      const reason =
        payload?.requiresVerification
          ? "the email needs verification first"
          : payload?.error || payload?.message || `HTTP ${response.status}`
      throw new Error(`Arena email sign-in failed: ${reason}.`)
    }
    if (payload?.user && payload.user.emailConfirmed === false) {
      throw new Error("Arena email sign-in succeeded but the email is not confirmed.")
    }

    this.captureCookies(account, response)
    const session = this.sessionValue(account)
    if (!session) {
      throw new Error("Arena sign-in did not return a usable session cookie.")
    }
    return session
  },

  // Supabase grant needs the public anon key; it is either configured or
  // discovered once from the site's own HTML/JS bundles.
  async anonKey(account) {
    const configured = String(account.opts.supabaseAnonKey || "").trim()
    if (configured) return configured
    const cached = account.state.get("anonKey")
    if (cached) return cached

    return account.singleFlight("anonKey", async () => {
      try {
        const response = await account.raw("/", {
          method: "GET",
          headers: { "user-agent": account.userAgent, accept: "text/html" }
        })
        const html = (await response.text().catch(() => "")).slice(0, 4_000_000)
        const matches = html.match(/eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g) || []
        for (const candidate of matches.slice(0, ANON_KEY_MAX)) {
          const role = jwtPayload(candidate)?.role
          if (role === "anon") {
            account.state.set("anonKey", candidate)
            return candidate
          }
        }
      } catch {
        // Discovery is best-effort; a configured key remains the reliable path.
      }
      return ""
    })
  },

  // Two refresh paths, most reliable first:
  //   1. Supabase refresh_token grant (needs the anon key)
  //   2. the origin's own Set-Cookie rotation on GET /
  async refreshSession(account, sessionValue) {
    const pasted = arenaRefreshTokenOf(sessionValue)
    // Supabase rotates the refresh token on every grant, so the one inside
    // the pasted cookie stops working after the first refresh. The live one
    // is kept in memory for this process and in the vault across restarts.
    const rotated = pasted ? resolveCredential(account.vault, pasted) : ""
    const refreshToken = account.state.get("supabaseRefresh") || rotated || pasted

    const anonKey = refreshToken ? await this.anonKey(account) : ""
    if (refreshToken && anonKey) {
      const base = supabaseAuthBase(sessionValue)
      if (base) {
        // The Supabase host is a different origin than apiBase, so this call
        // goes through plain fetch (the raw transport is bound to arena.ai).
        const grant = await fetchWithRedirects(fetch, `${base.replace(/\/+$/, "")}/token?grant_type=refresh_token`, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            apikey: anonKey,
            authorization: `Bearer ${anonKey}`,
            "user-agent": account.userAgent
          },
          body: JSON.stringify({ refresh_token: refreshToken })
        }).catch(() => null)
        if (grant?.ok) {
          const session = parseJsonSafe(await grant.text().catch(() => ""))
          if (session?.access_token) {
            const cookie = encodeArenaSession({
              access_token: session.access_token,
              refresh_token: session.refresh_token || refreshToken,
              expires_at:
                session.expires_at ||
                Math.floor(Date.now() / 1000) + Number(session.expires_in || 0)
            })
            account.state.set("cookie", cookie)
            account.state.delete("chunks")
            const next = String(session.refresh_token || "")
            if (next && next !== refreshToken) {
              account.state.set("supabaseRefresh", next)
              // Filed under the pasted token: the cookie in auth.json is
              // rewritten on each refresh, the pasted value is stable.
              if (pasted) account.vault?.set(pasted, next)
            }
            return cookie
          }
        }
      }
    }

    // Site rotation: an expired session cookie traded for a fresh one.
    try {
      const response = await account.raw("/", {
        method: "GET",
        headers: this.headers(account, sessionValue, { accept: "text/html" })
      })
      this.captureCookies(account, response)
      const fresh = this.sessionValue(account)
      if (fresh && fresh !== sessionValue && isArenaSessionUsable(fresh, 0)) {
        return fresh
      }
    } catch {
      // Cloudflare may challenge a bare fetch; the Supabase grant above is
      // the primary path.
    }
    return ""
  },

  // Returns a usable session cookie, refreshing or re-signing in as needed.
  async session(account, { force = false } = {}) {
    const state = account.state
    const credential = account.credential

    if (credential.kind === "email" && !state.get("cookie")) {
      return account.singleFlight("session", () => this.signInWithEmail(account))
    }

    const current = state.get("cookie") || (credential.kind === "cookie" ? credential.value : "")
    if (!force && current && isArenaSessionUsable(current, 60)) return current

    return account.singleFlight("session", async () => {
      const value = state.get("cookie") || (credential.kind === "cookie" ? credential.value : "")
      if (!force && value && isArenaSessionUsable(value, 60)) return value

      const refreshed = await this.refreshSession(account, value)
      if (refreshed) return refreshed

      if (credential.kind === "email") return this.signInWithEmail(account)

      throw new Error(
        "The Arena session expired and could not be refreshed. Open " +
          "https://arena.ai, sign in, and paste the new arena-auth-prod-v1 " +
          "cookie (or configure supabaseAnonKey so the embedded refresh " +
          "token can be used)."
      )
    })
  },

  // --- recaptcha ----------------------------------------------------------

  setRecaptchaToken(account, value) {
    const token = typeof value === "string" ? value.trim() : ""
    if (!/^[a-zA-Z0-9._=-]{12,8192}$/.test(token)) {
      return { ok: false, message: "Supply a fresh browser reCAPTCHA token as the action payload. It is not generated by this plugin." }
    }
    account.state.set("recaptcha", { token, at: Date.now() })
    return { ok: true, message: "Token stored in memory for the next Arena request. Arena must still verify it." }
  },

  peekRecaptchaToken(account) {
    const cached = account.state.get("recaptcha")
    if (cached && Date.now() - cached.at < RECAPTCHA_TTL_MS) return { token: cached.token, source: "action" }
    const token = typeof account.opts.recaptchaToken === "string" ? account.opts.recaptchaToken.trim() : ""
    if (token && !account.state.get("staticRecaptchaUsed")) return { token, source: "option" }
    return null
  },

  takeRecaptchaToken(account) {
    const next = this.peekRecaptchaToken(account)
    account.state.delete("recaptcha")
    if (next?.source === "option") account.state.set("staticRecaptchaUsed", true)
    return next?.token ?? ""
  },

  chatReadiness(account, { catalogue, modelCount }) {
    const hasToken = Boolean(this.peekRecaptchaToken(account))
    const verification = hasToken ? "one-attempt-available" : "browser-verification-required"
    const catalogueMessage = catalogue === "live" ? `Catalogue loaded (${modelCount} selectable models).` :
      catalogue === "cached" ? `Live catalogue unavailable; showing ${modelCount} cached models.` : "Live catalogue unavailable."
    return {
      ok: catalogue === "live" && modelCount > 0 && hasToken,
      catalogue,
      modelCount,
      verification,
      url: ARENA_BROWSER_URL,
      message: `${catalogueMessage} ${hasToken
        ? "One chat attempt is available; Arena must still accept verification. Test one model rather than the entire list."
        : `No fresh browser verification is available. Use arena-open-browser or open ${ARENA_BROWSER_URL} and test directly. No chat was sent.`}`
    }
  },

  // Keep Arena's inventories separate from models routable via Direct Chat.
  // A model name or leaderboard rank never implies Agent Mode support.
  mapModelModes(payload, chatModels) {
    const result = { coding: { sections: [], models: [] }, agent: { sections: [], models: [] } }
    const seen = { coding: new Set(), agent: new Set() }
    for (const section of arenaCatalogueRows(payload)) {
      const source = arenaSection(section)
      const mode = MODE_SECTIONS.get(source)
      if (!mode || section.complete === false || !Array.isArray(section.models)) continue
      if (!result[mode].sections.includes(source)) result[mode].sections.push(source)
      for (const entry of section.models) {
        const id = arenaEntryId(entry)
        if (!id || entry.userSelectable === false || seen[mode].has(id)) continue
        seen[mode].add(id)
        const name = [entry.displayName, entry.publicName, chatModels[id]?.name, id].find((value) => typeof value === "string" && value.trim()).trim()
        result[mode].models.push({ id, name, directChat: Object.hasOwn(chatModels, id) })
      }
    }
    return result
  },

  selectCatalogueModels(models, modes, opts) {
    const scope = modelScope(opts)
    if (scope === "chat") return models
    return Object.fromEntries((modes?.[scope]?.models ?? [])
      .filter((entry) => entry.directChat && Object.hasOwn(models ?? {}, entry.id))
      .map(({ id }) => [id, models[id]]))
  },

  mapModels(payload, defaults) {
    // The wire shape is a top-level ARRAY OF SECTIONS, not a flat model
    // list: [{arena: "text", models: [...], complete: true}, ...] — the
    // shape the Bridge's _refresh_public_model_catalog reads
    // (lmarena-bridge src/main.py) and its test pins
    // (tests/test_public_model_catalog.py). A section's `arena` is the
    // leaderboard section ("text", "vision", "document", "code",
    // "text-to-image", "search", "text-to-video", ...); the chat arena is
    // the text/vision/document group. The old code treated the top-level
    // array as models, so every section (no id/uuid) was skipped and the
    // map came back empty — which is why Magpie showed only the
    // arena-direct fallback.
    const CHAT_SENTINEL = 900_000_000_000_000
    const models = Object.create(null)

    const addEntry = (entry) => {
      if (!entry || typeof entry !== "object") return
      if (entry.userSelectable === false || entry.capabilities?.outputCapabilities?.text === false) return
      const id = arenaEntryId(entry)
      const name = [entry.displayName, entry.publicName, id].find((value) => typeof value === "string" && value.trim())?.trim()
      if (!id || !name) return
      if (models[id]) return // first occurrence wins (one model, many sections)
      // The name a user sees on the site ("claude-opus-5-5") is `publicName`,
      // which differs from both the display name and the UUID. It is kept as
      // an alias so a model id copied from the site — or from this plugin's
      // own fallback list — resolves instead of failing with "not in the
      // catalogue yet".
      const alias = typeof entry.publicName === "string" ? entry.publicName.trim() : ""
      models[id] = {
        id,
        name,
        alias: alias || undefined,
        limit: defaults.limit,
        tool_call: defaults.tool_call,
        // Arena publishes reasoning effort in the display name suffix.
        reasoning: /-(high|medium|low|xhigh)$/i.test(name),
        // Upstream advertising image/file input is not enough: this lane has
        // no upload path, so an attachment would never reach the site. Only
        // claim it once a real upload workflow exists.
        attachment: false
      }
    }

    const list = arenaCatalogueRows(payload)

    if (list.some((el) => el && typeof el === "object" && Array.isArray(el.models))) {
      // Sectioned wire shape: flatten the chat sections only. Models that
      // appear only in image/search/video/webdev sections are specialists,
      // not chat models — a chat completion against them can only fail.
      // Incomplete sections (complete === false) are skipped, not fatal:
      // a partial list is better than none, and the fallback covers the rest.
      for (const section of list) {
        if (!section || typeof section !== "object") continue
        if (!CHAT_ARENAS.has(arenaSection(section))) continue
        if (section.complete === false) continue
        if (!Array.isArray(section.models)) continue
        for (const entry of section.models) addEntry(entry)
      }
      return models
    }

    // Flat shape (the Bridge's merged/saved form and the existing
    // fixtures): entries carry rankByModality. Entries whose chat rank
    // sits at the sentinel (Number.MAX_SAFE_INTEGER) are image / video /
    // search specialists, not chat models — a chat completion against them
    // can only fail, so they stay out of the map.
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue
      if (entry.userSelectable === false) continue
      const chatRank = Number(entry.rankByModality?.chat)
      if (Number.isFinite(chatRank) && chatRank > CHAT_SENTINEL) continue
      addEntry(entry)
    }
    return models
  },

  // --- chat ---------------------------------------------------------------

  async chat(account, body, ctx) {
    const opts = ctx.opts

    let session
    try {
      session = await this.session(account)
    } catch (error) {
      const { status, body: payload } = sseErrorResponse(502, error.message)
      return new Response(payload, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    const messages = Array.isArray(body?.messages) ? body.messages : []
    if (!messages.some((m) => m?.role === "user")) {
      const { status, body: payload } = sseErrorResponse(400, "No user message in the request.")
      return new Response(payload, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    const requested = String(body?.model || "").trim() || "arena-direct"
    const direct = requested.toLowerCase() === "arena-direct"
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requested)
    let modelId = resolveCatalogueModel(account, requested)?.id
    if (!modelId && (!isUUID || modelScope(opts) !== "chat")) {
      await ctx.ensureCatalogue?.()
      modelId = resolveCatalogueModel(account, requested, this.fallbackModels)?.id
    }
    if (!modelId && isUUID) modelId = requested
    const modes = account.state.get("catalogueModes")
    const scope = modelScope(opts)
    if (direct) {
      const catalogue = account.state.get("catalogue") || this.fallbackModels
      const scoped = this.selectCatalogueModels(catalogue, modes, opts)
      modelId = Object.values(scoped).find((model) => model.id !== "arena-direct")?.id
      if (!modelId && scope !== "chat") {
        return arenaChatError("No Direct Chat models are listed in the selected Arena scope. Refresh the catalogue or use Arena's native mode on the website.", 400)
      }
    }
    if (!modelId) {
      const { status, body: payload } = sseErrorResponse(
        502,
        `Arena model "${requested || "(default)"}" is not in the account's catalogue yet. ` +
          `Use an id from the catalogue (they look like UUIDs), the "arena-direct" ` +
          `placeholder, or run the "refresh-models" action once online.`
      )
      return new Response(payload, {
        status,
        headers: { "content-type": "application/json" }
      })
    }

    const isModeOnly = ["coding", "agent"].some((mode) => modes?.[mode]?.models?.some(
      (entry) => entry.id === modelId && !entry.directChat
    ))
    if (isModeOnly || (scope !== "chat" && !modes?.[scope]?.models?.some(
      (entry) => entry.id === modelId && entry.directChat
    ))) {
      return arenaChatError(
        "This model is not verified for Arena Direct Chat in the selected scope. Use Arena's native mode on the website or select a model listed for Direct Chat.",
        400
      )
    }

    const recaptcha = this.takeRecaptchaToken(account)
    const host = new URL(opts.apiBase || this.defaults.apiBase).hostname
    const fixtureWithoutCaptcha = opts.allowMissingRecaptcha === true && (isLoopback(host) || host === "[::1]" || host.endsWith(".test"))
    if (!recaptcha && !fixtureWithoutCaptcha) {
      return arenaChatError(
        "Arena verification required before testing this model: no fresh reCAPTCHA token is available. " +
          "Run arena-chat-readiness to check the connection without sending a chat. " +
          "Use arena-open-browser to test directly, or sign in to the separate Arena API (official) provider with a platform key. " +
          "One web verification token does not authorize a bulk model test."
      )
    }

    // Neither lane has an upload path, so any image/file part would be
    // silently discarded by flattenContent. Say so once per request.
    const dropped = countNonTextParts(messages)
    if (dropped) {
      ctx.log?.warn?.(
        `arena: dropped ${dropped} attachment part(s) — this lane has no upload path`
      )
    }

    const hashes = hashChain(messages, requested)
    const conversations = account.state.get("conversations") || new Map()
    const reusable =
      messages[messages.length - 1]?.role === "user"
        ? pickConversation(conversations, hashes)
        : null

    const isNew = !reusable
    const prompt = isNew
      ? foldPrompt(messages, { budget: opts.historyFoldBudget })
      : flattenContent(messages[messages.length - 1]?.content)

    const conversationId = reusable?.conversationId || uuid7()
    const payload = {
      id: conversationId,
      ...(isNew ? { mode: "direct-battle" } : {}),
      modelAId: modelId,
      userMessageId: uuid7(),
      modelAMessageId: uuid7(),
      userMessage: {
        content: prompt,
        experimental_attachments: [],
        metadata: {}
      },
      modality: "text",
      recaptchaV3Token: recaptcha
    }

    const path = isNew
      ? "/nextjs-api/stream/create-evaluation"
      : `/nextjs-api/stream/post-to-evaluation/${conversationId}`

    // ctx.fetch carries the caller's abort signal, so cancelling the request
    // stops arena.ai generating instead of leaving it to burn quota.
    const response = await (ctx.fetch || account.raw)(path, {
      method: "POST",
      headers: this.headers(account, session, {
        "content-type": "text/plain;charset=UTF-8",
        accept: "text/event-stream"
      }),
      body: JSON.stringify(payload)
    })

    if (response.headers.get("cf-mitigated") === "challenge") {
      void response.body?.cancel().catch(() => {})
      const { status, body, headers } = sseErrorResponse(403,
        "The Arena website requires Cloudflare verification. Open the official site or use the Arena API provider.", response, "CLOUDFLARE_CHALLENGE")
      return new Response(body, { status, headers })
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {})
      // Do not recurse or replay a rejected chat with the same one-use token.
      return arenaChatError(response.status === 401
        ? "Arena rejected the session (401). Sign in again or refresh the session, then provide a fresh browser token."
        : "Arena declined verification (403). Complete the verification in your signed-in browser before trying again.",
      response.status)
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      const status = response.status >= 400 ? response.status : 502
      const { body: errBody, headers: errHeaders } = sseErrorResponse(status,
        `Arena chat failed (HTTP ${status}).${status === 429 ? " Respect Retry-After before trying again." : ""}`,
        response, failureCodeForStatus(status))
      return new Response(errBody, { status, headers: errHeaders })
    }

    // The turn is accepted — record the conversation for append-only reuse.
    rememberConversation(conversations, hashes, conversationId)
    account.state.set("conversations", conversations)

    return this.streamTurn(response.body, requested || modelId, ctx.signal)
  },

  // Streams a0/ag lines straight through as OpenAI chunks.
  async streamTurn(upstream, model, signal) {
    let failure = ""
    const encoder = new TextEncoder()

    // Same pseudo-200 hazard as the Infinall lane: arena.ai can answer 200 and
    // put a quota notice in the turn. Read until the text can no longer be a
    // canned notice before committing the stream, so a refusal becomes a real
    // 429 instead of being handed to the agent as the model's answer.
    const pre = []
    let verdict = null
    let quotaHit = null
    let preFailure = ""
    // The verdict phase collects every event until the first 160 chars of
    // text. A stream of endless reasoning/media before any text would grow
    // this list without bound, so it is capped and fails closed.
    const MAX_PRE_EVENTS = 1000
    for await (const line of sseLines(upstream, { signal })) {
      const events = parseArenaLine(line)
      const list = Array.isArray(events) ? events : [events]
      for (const event of list) {
        if (event.kind === "error") {
          preFailure = event.message
          break
        }
        if (event.kind !== "text") {
          if (pre.length >= MAX_PRE_EVENTS) {
            preFailure = "Arena stream produced too many events before the first text"
            break
          }
          pre.push(event)
          continue
        }
        pre.push(event)
        const text = pre.filter((e) => e.kind === "text").map((e) => e.text).join("")
        const hit = classify(text)
        if (hit.denial) {
          quotaHit = hit
          verdict = "quota"
          break
        }
        if (text.length >= 160) verdict = "prose"
      }
      if (verdict || preFailure) break
    }
    if (!verdict && !preFailure) {
      const text = pre.filter((e) => e.kind === "text").map((e) => e.text).join("")
      const hit = classify(text)
      if (hit.denial) {
        quotaHit = hit
        verdict = "quota"
      } else verdict = "prose"
    }

    if (verdict === "quota") {
      const limit = asRateLimit(quotaHit, { label: "Arena" })
      return new Response(JSON.stringify(limit.body), {
        status: limit.status,
        headers: {
          "content-type": "application/json",
          ...(limit.retryAfter ? { "retry-after": String(limit.retryAfter) } : {})
        }
      })
    }

    // What the pre-read consumed, then the rest of the stream.
    const replay = pre
    const stream = new ReadableStream({
      async start(controller) {
        const chunkId = `chatcmpl-${randomId().replace(/-/g, "").slice(0, 24)}`
        const created = Math.floor(Date.now() / 1000)
        const push = (delta, finish = null) =>
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: chunkId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta, finish_reason: finish }]
              })}\n\n`
            )
          )
        const raw = (text) => controller.enqueue(encoder.encode(text))

        push({ role: "assistant", content: "" })
        let finish = "stop"

        const emit = (event) => {
          if (event.kind === "text") push({ content: event.text })
          else if (event.kind === "reasoning") push({ reasoning_content: event.reasoning })
          else if (event.kind === "media") {
            const markdown =
              typeof event.media === "string"
                ? event.media
                : event.media?.url
                  ? `![media](${event.media.url})`
                  : ""
            if (markdown) push({ content: markdown })
          } else if (event.kind === "error") failure = event.message
          else if (event.kind === "finish") finish = event.finish || "stop"
        }

        // Everything the verdict phase already read, in order.
        for (const event of replay) emit(event)
        if (preFailure) failure = preFailure

        try {
          for await (const line of sseLines(upstream, { signal })) {
            const events = parseArenaLine(line)
            for (const event of Array.isArray(events) ? events : [events]) emit(event)
          }
        } catch (error) {
          failure = error?.message || "Arena stream failed"
        }

        if (failure) {
          raw(
            `data: ${JSON.stringify({
              error: { message: `Arena stream error: ${failure}`, type: "upstream_error" }
            })}\n\n`
          )
        }
        push({}, finish)
        raw("data: [DONE]\n\n")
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

  // --- auth.refresh hook ---------------------------------------------------

  async refreshAuth(auth, account) {
    const credential = account.credential
    if (credential.kind === "email") return auth
    try {
      const session = await this.session(account, { force: true })
      if (session && session !== credential.value) {
        return { ...auth, key: session, type: auth.type || "api" }
      }
    } catch {
      // Surface nothing here; the chat lane reports refresh failures with
      // full context.
    }
    return auth
  }
}
