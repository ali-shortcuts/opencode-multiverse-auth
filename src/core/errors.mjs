// @ts-check
// src/core/errors.mjs — reading upstream errors, and making sure no error
// that leaves the plugin can carry a credential.
//
// readError() and safeErrorMessage() are the two halves of the same rule:
// the first reads whatever the site sent, the second scrubs it before it
// reaches a client, a log line or a diagnosis. A raw upstream body can
// contain a URL with a token in it, a cookie fragment, or a header dump —
// the logger redacts, but the response did not, so the scrubbing has to
// happen here, at the boundary.

import { redact } from "./log.mjs"

// Query parameters whose values are never safe to repeat.
const SENSITIVE_PARAMS = /(token|secret|key|password|session|cookie|auth|code)/i

/**
 * safeErrorMessage(value, { maxLength }) -> string
 *
 * Turns anything an error can carry into a message that is safe to send to
 * a client or show in a diagnosis:
 *   - credentials embedded in a URL (userinfo, sensitive query params) are
 *     stripped before anything else runs;
 *   - known secret shapes (JWTs, Bearer headers, base64 sessions,
 *     refresh cookies, API keys) are redacted by the shared redact();
 *   - the result is capped, so a huge upstream body cannot flood a log.
 * The original message is never returned verbatim.
 *
 * @param {unknown} value
 * @param {{ maxLength?: number }} [options]
 * @returns {string}
 */
export function safeErrorMessage(value, { maxLength = 300 } = {}) {
  const obj = value && typeof value === "object" ? /** @type {Record<string, unknown>} */ (value) : null
  let text = String(obj?.message ?? value ?? "").trim()
  if (!text) return "Request failed"
  // userinfo in a URL: https://user:pass@host/ -> https://…redacted@host/
  text = text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/?#\s:@]+)(?::[^/?#\s@]*)?@/gi,
    "$1…redacted@"
  )
  // sensitive query params: ?token=abc&next=ok -> ?token=…redacted&next=ok
  text = text.replace(/([?&])([^=&#\s]+)=([^&#\s]*)/g, (match, sep, name, val) =>
    SENSITIVE_PARAMS.test(name) ? `${sep}${name}=…redacted` : match
  )
  text = redact(text)
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`
  return text || "Request failed"
}

/**
 * safeError(code, message) -> { code, message }
 *
 * A stable error code plus a scrubbed message: what outward-facing
 * responses should carry instead of a raw error.
 *
 * @param {unknown} code
 * @param {unknown} message
 * @returns {{ code: string, message: string }}
 */
export function safeError(code, message) {
  return { code: String(code || "error"), message: safeErrorMessage(message) }
}

/**
 * codedError(code, message) -> Error & { code: string }
 *
 * An Error that carries a stable machine-readable code. The code is part
 * of the type, so a @ts-check file can set and read it without a cast.
 * The message is scrubbed on the way in.
 *
 * @param {unknown} code
 * @param {unknown} message
 * @returns {Error & { code: string }}
 */
export function codedError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(safeErrorMessage(message)))
  error.code = String(code || "error")
  return error
}

/**
 * errorCode(error) -> string
 *
 * The stable code of a thrown value, or "" when it has none. Reads only
 * the code — never the message, which may carry a credential.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function errorCode(error) {
  if (!error || typeof error !== "object") return ""
  const code = /** @type {Record<string, unknown>} */ (error).code
  return typeof code === "string" ? code : ""
}

/**
 * errorMessage(error, fallback) -> string
 *
 * The scrubbed message of a thrown value, or the fallback when it has
 * none. Never returns a raw upstream message.
 *
 * @param {unknown} error
 * @param {unknown} [fallback]
 * @returns {string}
 */
export function errorMessage(error, fallback = "Request failed") {
  if (!error || typeof error !== "object") return safeErrorMessage(fallback)
  const message = /** @type {Record<string, unknown>} */ (error).message
  return safeErrorMessage(typeof message === "string" && message ? message : fallback)
}

/** @param {Response} response */
export async function readError(response) {
  const type = response.headers.get("content-type") || ""
  try {
    if (type.includes("application/json")) {
      const body = await response.json()
      return safeErrorMessage(
        body?.error?.message ||
          body?.error ||
          body?.message ||
          body?.detail ||
          `HTTP ${response.status}`
      )
    }
    const text = await response.text()
    return safeErrorMessage(text.slice(0, 300) || `HTTP ${response.status}`)
  } catch {
    return `HTTP ${response.status}`
  }
}

/** @param {number} status */
export function retryableStatus(status) {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  )
}

/** @param {number} status */
export function isAbsent(status) {
  return status === 404 || status === 405 || status === 501
}

/** @param {number} status */
export function isAuthFailure(status) {
  return status === 401 || status === 403
}

// Stable bridge failures. The guidance is safe to surface without including
// raw upstream response bodies or credentials.
export const PROTOCOL_ERROR_GUIDANCE = Object.freeze({
  AUTH_EXPIRED: "Check the account session or sign in again before trying another request.",
  AUTH_ROTATED: "Sign in again and replace the saved refresh credential.",
  CAPTCHA_REQUIRED: "Verify in the official Arena browser or use the separate Arena API provider.",
  CLOUDFLARE_CHALLENGE: "Complete verification on the official website; do not replay the protected request.",
  QUOTA_EXHAUSTED: "Wait for the limit to reset or check available credit.",
  PROTOCOL_DRIFT: "Check the protocol notes and report the named field without including raw responses.",
  UPSTREAM_BUSY: "Wait before trying another request; honor Retry-After if present.",
  STREAM_TRUNCATED: "The reply is incomplete; check the original tool outcome before attempting the turn again.",
  CONTEXT_BUDGET_EXCEEDED: "Shorten the protected recent content or raise the configured input budget."
})

/** @param {number} status @returns {keyof typeof PROTOCOL_ERROR_GUIDANCE | undefined} */
export function failureCodeForStatus(status) {
  if (status === 401 || status === 403) return "AUTH_EXPIRED"
  if (status === 402 || status === 429) return "QUOTA_EXHAUSTED"
  if (status >= 500) return "UPSTREAM_BUSY"
}
