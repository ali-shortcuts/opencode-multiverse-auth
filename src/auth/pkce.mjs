// src/auth/pkce.mjs
//
// PKCE (RFC 7636) plus the state/nonce plumbing a browser sign-in needs.
//
// This is built and tested now, and wired into the browser-oauth strategy
// (src/auth/strategies/browser-oauth.mjs) as a feature-detected path: it
// activates only for a provider that declares an authorize/token flow.
// Neither Infinall nor Arena offers one today — see the note at the bottom.
//
// Everything here is deliberately boring: S256 only, no "plain", constant-time
// comparison for state, and a verifier that never leaves the process.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

const VERIFIER_BYTES = 32

// Unreserved characters per RFC 7636 §4.1. A base64url encoding of 32 random
// bytes is 43 characters, inside the 43..128 window.
export function createVerifier(bytes = VERIFIER_BYTES) {
  return randomBytes(bytes).toString("base64url")
}

// S256 only. RFC 7636 also allows "plain", which provides no protection when
// the authorization code leaks, so it is not offered.
export function challengeFor(verifier) {
  return createHash("sha256").update(verifier).digest("base64url")
}

const token = (bytes = 32) => randomBytes(bytes).toString("base64url")

export function createState() {
  return token(24)
}

export function createNonce() {
  return token(24)
}

/**
 * verifyState(a, b) -> boolean
 *
 * Constant-time, and false for anything empty: a state that failed to be
 * created must not compare equal to another missing one.
 */
export function verifyState(expected, received) {
  if (!expected || !received) return false
  const a = Buffer.from(String(expected))
  const b = Buffer.from(String(received))
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * buildAuthorizeUrl(base, params) -> string
 *
 * Textbook authorization-code request with PKCE. Kept separate from the
 * caller so it can be tested without a network or a browser.
 */
export function buildAuthorizeUrl(base, params) {
  const url = new URL(base)
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue
    url.searchParams.set(key, String(value))
  }
  url.searchParams.set("response_type", "code")
  url.searchParams.set("code_challenge_method", "S256")
  return url.toString()
}

/**
 * start() -> { verifier, challenge, state, nonce, authorize(params) }
 *
 * One sign-in attempt. The verifier stays in this object and is handed back to
 * the caller only through finish(), so it cannot end up in a URL or a log.
 */
export function start() {
  const verifier = createVerifier()
  const challenge = challengeFor(verifier)
  const state = createState()
  const nonce = createNonce()

  return {
    state,
    nonce,
    // The challenge is public by design; the verifier is not.
    challenge,
    authorize(base, params = {}) {
      return buildAuthorizeUrl(base, {
        ...params,
        state,
        nonce,
        code_challenge: challenge
      })
    },
    /**
     * finish(callbackUrl) -> { code, state }
     *
     * Validates the callback's state before anything else is read out of it.
     * A mismatch throws instead of returning a code, so a stray or forged
     * redirect in another tab can never be exchanged.
     */
    finish(callbackUrl) {
      const url = new URL(String(callbackUrl))
      const got = url.searchParams.get("state")
      if (!verifyState(state, got)) {
        const error = new Error("Sign-in callback failed state validation.")
        error.code = "STATE_MISMATCH"
        throw error
      }
      const denied = url.searchParams.get("error")
      if (denied) {
        const error = new Error(
          `Sign-in was refused upstream: ${denied}` +
            (url.searchParams.get("error_description")
              ? ` (${url.searchParams.get("error_description")})`
              : "")
        )
        error.code = "ACCESS_DENIED"
        throw error
      }
      const code = url.searchParams.get("code")
      if (!code) {
        const error = new Error("Sign-in callback carried no authorization code.")
        error.code = "NO_CODE"
        throw error
      }
      return { code, verifier }
    }
  }
}

// ---------------------------------------------------------------------------
// Why this is wired up only as a feature-detected strategy
//
// A browser sign-in needs three things from the service: a sanctioned client
// registration, a redirect URI it will accept, and a token endpoint that
// returns a refreshable session. Neither lane publishes them today, so the
// browser-oauth strategy (src/auth/strategies/browser-oauth.mjs) returns
// false for both and the chain moves on to browser-capture and manual
// paste. The primitives are correct and tested, and the flow activates the
// day a service offers a connect path — it is never faked for a provider
// that has not declared the endpoints.
// ---------------------------------------------------------------------------
