// @ts-check
// src/auth/normalize.mjs
//
// One canonical shape for every credential, whatever form it arrived in.
//
// The two lanes already accept several paste formats (see
// src/core/session.mjs), and a browser capture adds two more (an OAuth
// token response, a minted access token). Everything downstream — the
// orchestrator, the vault, the loader — should only ever see one shape:
//
//   { kind, value, ... }
//
// kinds are the ones the adapters already return from credentialOf:
//   "refresh"  Infinall refresh_token cookie value
//   "access"   a bare JWT access token (Infinall, or a minted token)
//   "cookie"   the Arena arena-auth-prod-v1 session cookie value
//   "email"    Arena email:password (value is the pasted line, plus the
//              split email/password — the adapter signs in with it)
//   "oauth"    an OAuth token pair (access + refresh), for a provider
//              that offers a sanctioned authorize/token flow
//
// The input is never echoed back in an error: a rejected value is reported
// only as "not a credential this provider recognises", never with the
// value itself.

import { codedError, errorCode, errorMessage, safeErrorMessage } from "../core/errors.mjs"
import {
  normaliseArenaAuthInput,
  normaliseInfinallRefresh,
  looksLikeEmailCredentials
} from "../core/session.mjs"

const KINDS = new Set(["refresh", "access", "cookie", "email", "oauth"])

/**
 * @param {string} providerId
 * @returns {Error & { code: string }}
 */
function invalid(providerId) {
  return codedError(
    "INVALID_CREDENTIAL",
    `That is not a credential ${providerId || "this provider"} recognises.`
  )
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isBareJwt(text) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(text)
}

/**
 * normalizeCredential(providerId, input) -> { kind, value, ... }
 *
 * Accepts: a canonical { kind, value } object, an OAuth token response
 * ({ access_token, refresh_token, expires_in }), a minted token
 * ({ accessToken } or { token }), or any paste string the provider's
 * session normaliser accepts. Throws a safe INVALID_CREDENTIAL error for
 * anything it cannot canonicalise. The thrown message never contains the
 * input.
 *
 * @param {string} providerId
 * @param {unknown} input
 * @returns {import("../core/types.mjs").AuthCredential}
 */
export function normalizeCredential(providerId, input) {
  const provider = String(providerId || "").trim()

  if (input && typeof input === "object" && !Array.isArray(input)) {
    const obj = /** @type {Record<string, unknown>} */ (input)
    if (typeof obj.kind === "string" && KINDS.has(obj.kind) && typeof obj.value === "string" && obj.value.trim()) {
      const out = /** @type {import("../core/types.mjs").AuthCredential} */ ({
        kind: /** @type {import("../core/types.mjs").AuthCredential["kind"]} */ (obj.kind),
        value: obj.value.trim()
      })
      if (typeof obj.email === "string") out.email = obj.email
      if (typeof obj.password === "string") out.password = obj.password
      if (typeof obj.refresh === "string") out.refresh = obj.refresh
      if (typeof obj.expiresAt === "number") out.expiresAt = obj.expiresAt
      return out
    }
    if (typeof obj.access_token === "string" && obj.access_token.trim()) {
      return {
        kind: "oauth",
        value: obj.access_token.trim(),
        refresh: typeof obj.refresh_token === "string" ? obj.refresh_token.trim() : "",
        expiresAt:
          typeof obj.expires_in === "number" && obj.expires_in > 0
            ? Date.now() + Math.floor(obj.expires_in) * 1000
            : 0
      }
    }
    const minted =
      typeof obj.accessToken === "string" && obj.accessToken.trim()
        ? obj.accessToken.trim()
        : typeof obj.token === "string" && obj.token.trim()
          ? obj.token.trim()
          : ""
    if (minted) return { kind: "access", value: minted }
    throw invalid(provider)
  }

  const text = String(input ?? "").trim()
  if (!text) throw invalid(provider)

  if (provider === "infinall") {
    if (isBareJwt(text)) return { kind: "access", value: text }
    const refresh = normaliseInfinallRefresh(text)
    if (refresh) return { kind: "refresh", value: refresh }
    throw invalid(provider)
  }

  if (provider === "arena") {
    const email = looksLikeEmailCredentials(text)
    if (email) return { kind: "email", value: text, ...email }
    const cookie = normaliseArenaAuthInput(text)
    if (cookie) return { kind: "cookie", value: cookie }
    throw invalid(provider)
  }

  throw invalid(provider)
}

/**
 * safeNormalize(providerId, input) -> { ok, credential } | { ok: false, code, message }
 *
 * The non-throwing twin, for callers that report a result object instead
 * of raising. The message is scrubbed; the input never appears in it.
 *
 * @param {string} providerId
 * @param {unknown} input
 * @returns {{ ok: true, credential: import("../core/types.mjs").AuthCredential } | { ok: false, code: string, message: string }}
 */
export function safeNormalize(providerId, input) {
  try {
    return { ok: true, credential: normalizeCredential(providerId, input) }
  } catch (error) {
    return {
      ok: false,
      code: errorCode(error) || "INVALID_CREDENTIAL",
      message: errorMessage(error, "Invalid credential")
    }
  }
}
