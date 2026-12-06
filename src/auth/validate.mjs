// @ts-check
// src/auth/validate.mjs
//
// One lightweight probe that proves a new credential actually
// authenticates — and fails closed when the provider answers with a login
// page, a consent page or a challenge instead.
//
// The probe itself is injected by the caller (each adapter knows its own
// endpoint), so this module owns only the classification: what counts as
// authenticated, what counts as a challenge, and what must never leak.
// The probe response body is never included in any result, log line or
// error: a body can contain a session, a redirect to a login page with a
// token in the query, or an HTML page full of scripts.

import { safeErrorMessage } from "../core/errors.mjs"

// Markers of a page that wants a human, not a credential. Matched
// case-insensitively against an HTML body, and only together with an HTML
// content type — a JSON error that happens to contain the word "captcha"
// in a message is not a challenge page.
const CHALLENGE_MARKERS = [
  "just a moment",
  "cloudflare",
  "captcha",
  "verify you are human",
  "attention required",
  "sign in",
  "log in",
  "consent",
  "challenge"
]

/**
 * isLoginOrChallengePage({ status, contentType, body }) -> { html, challenge }
 *
 * html is true when the response is an HTML page at all; challenge is true
 * when it also looks like a login / consent / challenge page. A JSON API
 * never returns HTML, so any HTML here means the credential did not reach
 * the API — the sign-in must fail closed either way.
 *
 * @param {{ status?: number, contentType?: string, body?: string }} [response]
 * @returns {{ html: boolean, challenge: boolean }}
 */
export function isLoginOrChallengePage({ status = 0, contentType = "", body = "" } = {}) {
  const html = String(contentType || "").toLowerCase().includes("text/html")
  if (!html) return { html: false, challenge: false }
  const text = String(body || "").toLowerCase()
  const challenge =
    status === 403 ||
    status === 429 ||
    CHALLENGE_MARKERS.some((marker) => text.includes(marker))
  return { html: true, challenge }
}

/**
 * validateCredential(credential, { probe, signal }) ->
 *   { ok: true, credential, lastVerifiedAt } |
 *   { ok: false, code, message }
 *
 * probe is an async function (credential) => one of:
 *   { ok: true, credential? }            the credential authenticates
 *   { ok: false, kind: "auth" }          401/403: the credential is rejected
 *   { ok: false, kind: "challenge" }     an HTML login/consent/challenge page
 *   { ok: false, kind: "error", message? } anything else
 * The probe may return a transformed credential (an email sign-in returns
 * the session cookie it minted); that is the credential that gets persisted.
 * A thrown probe is an "error", never a success.
 *
 * @param {import("../core/types.mjs").AuthCredential} credential
 * @param {{ probe?: function(import("../core/types.mjs").AuthCredential, Object=): Promise<unknown>, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, credential?: Object, lastVerifiedAt?: number, code?: string, message?: string }>}
 */
export async function validateCredential(credential, { probe, signal } = {}) {
  if (signal?.aborted) {
    return { ok: false, code: "CANCELLED", message: "Sign-in was cancelled." }
  }
  if (typeof probe !== "function") {
    return { ok: false, code: "PROBE_FAILED", message: "The credential could not be checked." }
  }
  let outcome
  try {
    outcome = await probe(credential)
  } catch (error) {
    return {
      ok: false,
      code: "PROBE_FAILED",
      message: safeErrorMessage(error instanceof Error ? error.message : "The credential could not be checked.")
    }
  }
  if (signal?.aborted) {
    return { ok: false, code: "CANCELLED", message: "Sign-in was cancelled." }
  }
  if (!outcome || typeof outcome !== "object") {
    return { ok: false, code: "PROBE_FAILED", message: "The credential could not be checked." }
  }
  const result = /** @type {Record<string, unknown>} */ (outcome)
  if (result.ok === true) {
    const next =
      result.credential && typeof result.credential === "object"
        ? /** @type {{ kind: string, value: string }} */ (result.credential)
        : credential
    return { ok: true, credential: next, lastVerifiedAt: Date.now() }
  }
  if (result.kind === "challenge") {
    return {
      ok: false,
      code: "CHALLENGE",
      message:
        "The provider asked for extra verification. The plugin stopped " +
        "rather than continue — finish the check in your browser, then try again."
    }
  }
  if (result.kind === "auth") {
    return {
      ok: false,
      code: "AUTH_FAILED",
      message: "The credential was rejected. Sign in again with a fresh one."
    }
  }
  return {
    ok: false,
    code: "PROBE_FAILED",
    message: safeErrorMessage(result.message || "The credential could not be checked.")
  }
}
