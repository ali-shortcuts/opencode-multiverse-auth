// @ts-check
// src/core/http.mjs — v5
//
// The rule this file exists to enforce:
//   magpie already retries, rests and fails over. It reads the vendor's
//   429 and its Retry-After to decide how long to rest an account,
//   and treats 5xx as "busy" and moves to the next group member.
//   So on the CHAT path we retry nothing that magpie understands.
//   We only retry what magpie never sees: a dead socket.

import { sameOrigin, joinPath } from "./url.mjs"
import { signedHeaders } from "./headers.mjs"

// --- redirect policy ------------------------------------------------------
//
// A credential-bearing request must never be carried to another host by a
// redirect, and must never downgrade from HTTPS to HTTP. fetch's default
// ("follow") does both silently, and the old `redirect: "error"` refused
// even a harmless same-origin redirect (a trailing slash, a versioned
// path). So credential-bearing requests go through fetchWithRedirects:
//
//   - every hop uses redirect: "manual" (nothing is followed implicitly);
//   - only same-origin redirects are followed, at most 3;
//   - HTTPS -> HTTP is refused;
//   - a loop (an already-seen URL) is refused;
//   - Authorization/Cookie headers are never carried to another origin,
//     because a cross-origin hop is refused before it is made;
//   - 303 (and 301/302 for a POST) become GET with the body dropped, the
//     way browsers do it; 307/308 keep method and body, but only when the
//     body can be replayed — a stream or FormData body is never re-sent,
//     the redirect is refused instead.
//
// Error messages carry no URL: a Location header can hold a token in its
// query string, and that must not end up in a log or a client error.

export const MAX_REDIRECTS = 3

/**
 * @param {unknown} body
 * @returns {boolean}
 */
function isReplayableBody(body) {
  if (body == null) return true
  return (
    typeof body === "string" ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof URLSearchParams ||
    (typeof Blob !== "undefined" && body instanceof Blob)
  )
}

/**
 * @param {typeof fetch | undefined} fetchImpl
 * @param {string | URL | Request} input
 * @param {RequestInit} [init]
 * @param {{ maxRedirects?: number }} [options]
 * @returns {Promise<Response>}
 */
export async function fetchWithRedirects(fetchImpl, input, init = {}, { maxRedirects = MAX_REDIRECTS } = {}) {
  const send = typeof fetchImpl === "function" ? fetchImpl : fetch
  let current = new URL(String(input))
  let method = String(init.method || "GET").toUpperCase()
  let headers = new Headers(init.headers || {})
  let body = init.body ?? null
  const seen = new Set([current.href])

  for (let hops = 0; ; hops += 1) {
    const response = await send(current, {
      ...init,
      method,
      headers,
      body,
      redirect: "manual"
    })
    const location = response.headers.get("location")
    const isRedirect = response.status >= 300 && response.status < 400 && location
    if (!isRedirect) return response

    const drop = () => response.body?.cancel().catch(() => {})
    if (hops >= maxRedirects) {
      await drop()
      throw new Error(`Redirect limit reached (${maxRedirects} hops)`)
    }
    const next = new URL(location, current)
    // The downgrade check runs first so a same-host HTTPS -> HTTP hop gets
    // the precise error; any scheme change is also an origin change, so
    // without this order the cross-origin message would swallow it.
    if (current.protocol === "https:" && next.protocol !== "https:") {
      await drop()
      throw new Error("Refused HTTPS-to-HTTP redirect downgrade")
    }
    if (next.origin !== current.origin) {
      await drop()
      throw new Error(`Refused cross-origin redirect to ${next.origin}`)
    }
    if (seen.has(next.href)) {
      await drop()
      throw new Error("Redirect loop detected")
    }
    seen.add(next.href)

    // 300/304/305/306 carry no Location worth following.
    if (response.status !== 301 && response.status !== 302 && response.status !== 303 && response.status !== 307 && response.status !== 308) {
      return response
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET"
      body = null
      headers.delete("content-type")
      headers.delete("content-length")
    } else if ((response.status === 307 || response.status === 308) && !isReplayableBody(body)) {
      await drop()
      throw new Error("Refused redirect: request body cannot be replayed")
    }
    await drop()
    current = next
  }
}

const NETWORK_ERRORS = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN",
  "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET"
])

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isNetworkError(error) {
  if (!error) return false
  const err = /** @type {Record<string, unknown>} */ (error && typeof error === "object" ? error : {})
  if (err.name === "TimeoutError") return true
  const cause = /** @type {Record<string, unknown>} */ (err.cause && typeof err.cause === "object" ? err.cause : {})
  const code = err.code || cause.code
  if (typeof code === "string" && NETWORK_ERRORS.has(code)) return true
  return /fetch failed|socket|network|ECONN/i.test(typeof err.message === "string" ? err.message : "")
}

/**
 * @param {number} ms
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort)
      resolve()
    }, ms)
    timer.unref?.()
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      reject(signal?.reason || new DOMException("Aborted", "AbortError"))
    }
    if (signal?.aborted) return abort()
    signal?.addEventListener("abort", abort, { once: true })
  })
}

/**
 * @param {AbortSignal | null | undefined} parent
 * @param {number} timeoutMs
 * @returns {{ signal: AbortSignal, dispose: function(): void }}
 */
function withTimeout(parent, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Request timed out", "TimeoutError"))
  }, timeoutMs)
  timer.unref?.()
  const onAbort = () => {
    controller.abort(parent?.reason || new DOMException("Aborted", "AbortError"))
  }
  if (parent?.aborted) onAbort()
  else parent?.addEventListener("abort", onAbort, { once: true })
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer)
      parent?.removeEventListener("abort", onAbort)
    }
  }
}

// magpie answers 502 "not an API reply" when a provider returns HTML.
// Catching it here gives the user the real reason instead.
/** @param {Response} response @returns {boolean} */
function looksLikeWebPage(response) {
  const type = response.headers.get("content-type") || ""
  if (type.includes("text/html")) return true
  if (response.status === 200 && type === "") return true
  return false
}

/**
 * The metadata the signed transport stamps onto a request.
 *
 * @typedef {Object} TransportMeta
 * @property {string} label
 * @property {string} [authScheme]
 * @property {string} [userAgent]
 * @property {string} [clientTag]
 * @property {Record<string, string>} [extraHeaders]
 */

/**
 * @param {{ token: string, baseURL: string, meta: TransportMeta, timeoutMs: number, mode?: string, networkRetries?: number, log?: { debug?: function(...unknown): void } }} options
 * @returns {function(string | URL | Request, RequestInit=): Promise<Response>}
 */
export function createTransport({
  token, baseURL, meta, timeoutMs,
  mode = "chat",            // "chat" | "meta"
  networkRetries = 1,
  networkRetryBaseMs = 300,
  log
}) {
  // meta requests are not routed by magpie, so they may retry a little
  const attempts = networkRetries + 1

  /** @param {string | URL | Request} input @param {RequestInit} [init] */
  return async function transport(input, init = {}) {
    const target = sameOrigin(input, baseURL)
    let lastError

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const scope = withTimeout(init?.signal, timeoutMs)
      try {
        const response = await fetchWithRedirects(fetch, target, {
          ...init,
          headers: signedHeaders(init, token, meta),
          signal: scope.signal
          // no proxy option on purpose: magpie applies the user's proxy
        })

        if (looksLikeWebPage(response)) {
          await response.body?.cancel().catch(() => {})
          throw new Error(
            `${meta.label}: the endpoint answered with a web page, not an API ` +
            `reply. Check that apiBase points at the API and ends in /v1.`
          )
        }

        // 401, 403, 429 and 5xx go straight back to magpie, untouched,
        // with Retry-After intact, so it rests the account correctly.
        return response
      } catch (error) {
        lastError = error
        const err = /** @type {Record<string, unknown>} */ (error && typeof error === "object" ? error : {})
          const retryable =
            mode !== "chat" || String(init?.method || "GET").toUpperCase() === "GET" || !init?.body
        const fatal =
          attempt === attempts - 1 ||
          init?.signal?.aborted ||
          err.name === "AbortError" ||
          !isNetworkError(error) ||
          !retryable
        if (fatal) throw error
        log?.debug?.(`network retry ${attempt + 1} for ${mode}`)
        const base = Math.max(0, Number(networkRetryBaseMs) || 300)
        const backoff = Math.min(base * 2 ** attempt, 8_000)
        const jitter = Math.floor(Math.random() * Math.max(1, Math.min(250, backoff / 2)))
        await sleep(backoff + jitter, init?.signal)
      } finally {
        scope.dispose()
      }
    }
    throw lastError || new Error("Request failed")
  }
}

// --- raw bridge transport ------------------------------------------------
//
// The web-chat lanes need exact protocol headers of their own (Cookie jars,
// multipart boundaries, arena's text/plain body). The raw transport enforces
// the same security envelope as the signed one — same-origin guard, HTTPS,
// redirect error, header timeout — but never mutates headers, so an adapter
// speaks its site's dialect verbatim. The timeout covers the request
// hand-off only; streaming bodies are consumed by the caller afterwards.

/**
 * @param {{ origin?: string, timeoutMs?: number, log?: { debug?: function(...unknown): void }, maxRedirects?: number }} [options]
 * @returns {function(string | URL | Request, RequestInit=): Promise<Response>}
 */
export function createRawTransport({ origin, timeoutMs = 120_000, log, maxRedirects } = {}) {
  if (!origin) throw new Error("raw transport: no origin given")
  /** @param {string | URL | Request} input @param {RequestInit} [init] */
  return async function raw(input, init = {}) {
    // Absolute targets are guarded by origin; bare paths ("/auth/refresh")
    // are concatenated onto the full apiBase, so "https://host/api/v1" +
    // "/auth/refresh" reaches "/api/v1/auth/refresh" like the web client.
    const text = String(input)
    const target = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || input instanceof URL || input instanceof Request
      ? sameOrigin(input, origin)
      : sameOrigin(joinPath(origin, text), origin)
    const scope = withTimeout(init?.signal, timeoutMs)
    try {
      const response = await fetchWithRedirects(fetch, target, {
        ...init,
        signal: scope.signal
        // no proxy option on purpose: magpie applies the user's proxy
      }, { maxRedirects })
      return response
    } catch (error) {
      const err = /** @type {Record<string, unknown>} */ (error && typeof error === "object" ? error : {})
      log?.debug?.(`raw transport failed: ${err.message || error}`)
      throw error
    } finally {
      scope.dispose()
    }
  }
}

// --- retained utilities (v4) -------------------------------------------
// The v5 transport no longer retries HTTP statuses and does not call
// these helpers itself. They stay exported so the original conformance
// checks keep passing and callers can still inspect retry semantics.
/**
 * @param {Response | null} response
 * @param {number} attempt
 * @returns {number}
 */
export function retryDelay(response, attempt) {
  const header = response?.headers?.get?.("retry-after")
  if (header) {
    const seconds = Number(header)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 30_000)
    }
    const date = Date.parse(header)
    if (Number.isFinite(date)) {
      return Math.min(Math.max(date - Date.now(), 0), 30_000)
    }
  }
  return Math.min(500 * 2 ** attempt, 8_000) + Math.floor(Math.random() * 250)
}

/**
 * @param {RequestInit} [init]
 * @returns {boolean}
 */
export function canRetry(init) {
  if (!init?.body) return true
  const body = init.body
  return (
    typeof body === "string" ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof URLSearchParams ||
    (typeof Blob !== "undefined" && body instanceof Blob)
  )
}
