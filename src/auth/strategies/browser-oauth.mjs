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
import { safeErrorMessage } from "../../core/errors.mjs"

/**
 * @param {{ openBrowser?: function(string): Promise<unknown>, startCaptureServer?: function(object): Promise<object>, fetch?: function(string, object): Promise<unknown> }} [deps]
 * @returns {{ id: string, isSupported: function(object): boolean, begin: function(object): Promise<unknown>, onCapture: function(object): null, cancel: function(): void }}
 */
export function createBrowserOAuthStrategy({
  openBrowser = realOpenBrowser,
  startCaptureServer = realStartCaptureServer,
  fetch: fetchFn = globalThis.fetch
} = {}) {
  let server = null
  let cancelled = false

  const strategy = {
    id: "browser-oauth",

    /**
     * Supported only when the adapter declares an authorize URL and a
     * token URL. Neither Infinall nor Arena does today.
     *
     * @param {{ auth?: { authorizeUrl?: string, tokenUrl?: string } }} provider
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
     * @param {{ provider?: { id?: string, auth?: object }, signal?: AbortSignal, timeoutMs?: number, log?: { debug?: function(...unknown): void }, openBrowser?: boolean, onReady?: function(object): void }} ctx
     */
    async begin(ctx) {
      const provider = ctx?.provider || {}
      const auth = provider.auth || {}
      if (!auth.authorizeUrl || !auth.tokenUrl) {
        const error = new Error(`This provider does not offer a browser OAuth flow.`)
        error.code = "OAUTH_UNSUPPORTED"
        throw error
      }
      cancelled = false
      const verifier = createVerifier()
      const challenge = challengeFor(verifier)
      const state = createState()
      const timeoutMs = ctx?.timeoutMs || 300_000
      // The server's result does not carry the callback's return value, so
      // the token response is kept here until the attempt settles.
      let tokenResponse = null

      const onAbort = () => strategy.cancel()
      if (ctx?.signal) {
        if (ctx.signal.aborted) {
          const error = new Error("Sign-in was cancelled.")
          error.code = "CANCELLED"
          throw error
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true })
      }

      try {
        server = await startCaptureServer({
          state,
          timeoutMs,
          onCallback: async ({ code, state: gotState }) => {
            if (!verifyState(state, gotState)) {
              const error = new Error("The sign-in response did not match this attempt.")
              error.code = "STATE_MISMATCH"
              throw error
            }
            tokenResponse = await strategy.exchangeCode({ provider, code, verifier, redirectUri: server.url })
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
          const error = new Error("Sign-in was cancelled.")
          error.code = "CANCELLED"
          throw error
        }
        if (!result?.ok) {
          const error = new Error(
            result?.reason === "timeout"
              ? "The browser sign-in timed out. Try again, or use manual paste."
              : result?.reason === "access_denied"
                ? "The sign-in was cancelled in the browser."
                : "The browser sign-in did not complete. Try again, or use manual paste."
          )
          error.code = result?.reason === "timeout" ? "TIMEOUT" : result?.reason === "access_denied" ? "CANCELLED" : "OAUTH_FAILED"
          throw error
        }
        if (!tokenResponse) {
          const error = new Error("The browser sign-in did not return a token.")
          error.code = "OAUTH_FAILED"
          throw error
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
     * @param {{ provider?: { auth?: object }, code: string, verifier: string, redirectUri: string }} options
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
      let response
      try {
        response = await fetchWithRedirects(fetchFn, auth.tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: body.toString()
        })
      } catch (error) {
        const out = new Error(`The token exchange failed: ${safeErrorMessage(error?.message || "network error")}`)
        out.code = "TOKEN_EXCHANGE_FAILED"
        throw out
      }
      const text = await response.text().catch(() => "")
      let payload = null
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
      if (!response.ok || !payload || typeof payload.access_token !== "string" || !payload.access_token) {
        const out = new Error("The provider did not return a token for the authorization code.")
        out.code = "TOKEN_EXCHANGE_FAILED"
        throw out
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
