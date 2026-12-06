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
