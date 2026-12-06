// @ts-check
// src/auth/strategies/browser-oauth.mjs
//
// Strategy "browser-oauth": the preferred browser path, for a provider
// that offers a sanctioned authorize/token flow that can redirect to a
// loopback redirect_uri.
//
//   1. Build a PKCE verifier + challenge and a single-use state.
//   2. Start the loopback callback server.
//   3. Open the system browser to the authorize URL (redirect_uri is the
//      loopback callback).
//   4. The provider redirects back with a code; the state is verified.
//   5. Exchange the code for tokens over HTTPS (the project's
//      redirect-safe fetch: same-origin redirects only, no downgrade,
//      credential headers never forwarded).
//   6. Resolve with the token response; the orchestrator normalizes it.
//
// isSupported returns false unless the adapter declares BOTH an
// authorize URL and a token URL. Neither current provider does, so this
// strategy is implemented and tested against a fake OAuth server only —
// it must never be claimed as working for a provider that has not
// declared the endpoints. Do not fake it.

import { createState, createVerifier, challengeFor, verifyState, buildAuthorizeUrl } from "../pkce.mjs"
import { openBrowser as realOpenBrowser } from "../browser.mjs"
import { startCaptureServer as realStartCaptureServer } from "../capture-server.mjs"
import { fetchWithRedirects } from "../../core/http.mjs"
import { codedError, errorMessage, safeErrorMessage } from "../../core/errors.mjs"

/**
 * @param {{ openBrowser?: function(string): Promise<unknown>, startCaptureServer?: function(Object): Promise<import("../../core/types.mjs").CaptureServerHandle>, fetch?: typeof fetch }} [deps]
 * @returns {import("../../core/types.mjs").AuthStrategy}
 */
export function createBrowserOAuthStrategy({
  openBrowser = realOpenBrowser,
  startCaptureServer = realStartCaptureServer,
  fetch: fetchFn = globalThis.fetch
} = {}) {
  /** @type {import("../../core/types.mjs").CaptureServerHandle | null} */
  let server = null
  let cancelled = false

  const strategy = {
    id: "browser-oauth",

    /**
     * Supported only when the adapter declares an authorize URL and a
     * token URL. Neither Infinall nor Arena does today.
     *
     * @param {import("../../core/types.mjs").SignInProvider} provider
     * @returns {boolean}
     */
    isSupported(provider) {
      const auth = provider?.auth || {}
      return Boolean(auth.authorizeUrl && auth.tokenUrl)
    },

    /**
     * begin({ provider, signal, timeoutMs, log }) -> the token response
     *
     * When the caller is a host that opens the URL itself (the host's
     * authorize flow), pass openBrowser: false and onReady: the strategy
     * then only starts the server and reports the authorize URL through
     * onReady({ authorizeUrl, callbackUrl, loginUrl }) instead of opening it.
     *
     * @param {import("../../core/types.mjs").StrategyContext} ctx
     * @returns {Promise<Object>}
     */
    async begin(ctx) {
      const provider = /** @type {import("../../core/types.mjs").SignInProvider} */ (ctx?.provider || {})
      const auth = provider.auth || {}
      if (!auth.authorizeUrl || !auth.tokenUrl) {
        throw codedError("OAUTH_UNSUPPORTED", "This provider does not offer a browser OAuth flow.")
      }
      cancelled = false
      const verifier = createVerifier()
      const challenge = challengeFor(verifier)
      const state = createState()
      const timeoutMs = ctx?.timeoutMs || 300_000
      // The server's result does not carry the callback's return value, so
      // the token response is kept here until the attempt settles.
      /** @type {Object | null} */
      let tokenResponse = null

      const onAbort = () => strategy.cancel()
      if (ctx?.signal) {
        if (ctx.signal.aborted) {
          throw codedError("CANCELLED", "Sign-in was cancelled.")
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true })
      }

      try {
        server = await startCaptureServer({
          state,
          timeoutMs,
          onCallback: async (/** @type {Object} */ callback) => {
            const { code, state: gotState } = /** @type {{ code?: string, state?: string }} */ (callback)
            if (!verifyState(state, gotState)) {
              throw codedError("STATE_MISMATCH", "The sign-in response did not match this attempt.")
            }
            tokenResponse = await strategy.exchangeCode({ provider, code: code || "", verifier, redirectUri: server?.url || "" })
            return "exchanged"
          },
          log: ctx?.log
        })

        const authorizeUrl = buildAuthorizeUrl(auth.authorizeUrl, {
          client_id: auth.clientId || "",
          redirect_uri: server.url,
          scope: auth.scope || "",
          state,
          nonce: state,
          code_challenge: challenge
        })

        // The host's authorize flow opens the URL itself: it passes
        // openBrowser: false and learns the authorize URL through onReady.
        try {
          ctx?.onReady?.({
            authorizeUrl,
            callbackUrl: server.url,
            loginUrl: auth.loginUrl || ""
          })
        } catch {}
        if (ctx?.openBrowser !== false) await openBrowser(authorizeUrl)

        const result = await server.result
        if (cancelled) {
          throw codedError("CANCELLED", "Sign-in was cancelled.")
        }
        // The reason carries the callback handler's own code when it
        // failed (STATE_MISMATCH, TOKEN_EXCHANGE_FAILED, ...); a plain
        // "closed" is a failed attempt, not a specific error.
        const outcome = /** @type {{ ok?: boolean, reason?: string }} */ (result)
        if (!outcome?.ok) {
          const reason = outcome?.reason || ""
          throw codedError(
            reason === "timeout"
              ? "TIMEOUT"
              : reason === "access_denied"
                ? "CANCELLED"
                : reason && reason !== "closed"
                  ? reason
                  : "OAUTH_FAILED",
            reason === "timeout"
              ? "The browser sign-in timed out. Try again, or use manual paste."
              : reason === "access_denied"
                ? "The sign-in was cancelled in the browser."
                : "The browser sign-in did not complete. Try again, or use manual paste."
          )
        }
        if (!tokenResponse) {
          throw codedError("OAUTH_FAILED", "The browser sign-in did not return a token.")
        }
        return tokenResponse
      } finally {
        if (ctx?.signal) ctx.signal.removeEventListener("abort", onAbort)
        try {
          server?.close()
        } catch {}
        server = null
      }
    },

    /**
     * exchangeCode({ provider, code, verifier, redirectUri }) -> token response
     *
     * The code is exchanged over HTTPS with the redirect-safe fetch. The
     * response body is parsed as JSON and returned raw; the orchestrator
     * normalizes it. A non-JSON or error response is a safe failure — the
     * body is never included in the error.
     *
     * @param {{ provider?: import("../../core/types.mjs").SignInProvider, code: string, verifier: string, redirectUri: string }} options
     * @returns {Promise<Object>}
     */
    async exchangeCode({ provider, code, verifier, redirectUri }) {
      const auth = provider?.auth || {}
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        ...(auth.clientId ? { client_id: auth.clientId } : {})
      })
      /** @type {Response} */
      let response
      try {
        response = await fetchWithRedirects(fetchFn, auth.tokenUrl || "", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: body.toString()
        })
      } catch (error) {
        throw codedError("TOKEN_EXCHANGE_FAILED", `The token exchange failed: ${safeErrorMessage(errorMessage(error, "network error"))}`)
      }
      const text = await response.text().catch(() => "")
      /** @type {Object | null} */
      let payload = null
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
      const token = /** @type {{ access_token?: string }} */ (payload)
      if (!response.ok || !payload || typeof token.access_token !== "string" || !token.access_token) {
        throw codedError("TOKEN_EXCHANGE_FAILED", "The provider did not return a token for the authorization code.")
      }
      return payload
    },

    onCapture() {
      return null
    },

    cancel() {
      cancelled = true
      try {
        server?.close()
      } catch {}
      server = null
    }
  }

  return strategy
}
