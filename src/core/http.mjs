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

const NETWORK_ERRORS = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN",
  "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET"
])

function isNetworkError(error) {
  if (!error) return false
  if (error.name === "TimeoutError") return true
  const code = error.code || error.cause?.code
  if (code && NETWORK_ERRORS.has(code)) return true
  return /fetch failed|socket|network|ECONN/i.test(error.message || "")
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    if (!signal) return
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason || new DOMException("Aborted", "AbortError"))
    }
    if (signal.aborted) return abort()
    signal.addEventListener("abort", abort, { once: true })
  })
}

function withTimeout(parent, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Request timed out", "TimeoutError"))
  }, timeoutMs)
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
function looksLikeWebPage(response) {
  const type = response.headers.get("content-type") || ""
  if (type.includes("text/html")) return true
  if (response.status === 200 && type === "") return true
  return false
}

export function createTransport({
  token, baseURL, meta, timeoutMs,
  mode = "chat",            // "chat" | "meta"
  networkRetries = 1,
  log
}) {
  // meta requests are not routed by magpie, so they may retry a little
  const attempts = networkRetries + 1

  return async function transport(input, init = {}) {
    const target = sameOrigin(input, baseURL)
    let lastError

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const scope = withTimeout(init?.signal, timeoutMs)
      try {
        const response = await fetch(target, {
          ...init,
          headers: signedHeaders(init, token, meta),
          signal: scope.signal,
          redirect: "error"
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
        const retryable =
          mode !== "chat" || init?.method === "GET" || !init?.body
        const fatal =
          attempt === attempts - 1 ||
          init?.signal?.aborted ||
          error?.name === "AbortError" ||
          !isNetworkError(error) ||
          !retryable
        if (fatal) throw error
        log?.debug(`network retry ${attempt + 1} for ${mode}`)
        await sleep(300 * 2 ** attempt, init?.signal)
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

export function createRawTransport({ origin, timeoutMs = 120_000, log } = {}) {
  if (!origin) throw new Error("raw transport: no origin given")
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
      const response = await fetch(target, {
        ...init,
        signal: scope.signal,
        redirect: "error"
        // no proxy option on purpose: magpie applies the user's proxy
      })
      return response
    } catch (error) {
      log?.debug?.(`raw transport failed: ${error?.message || error}`)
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
