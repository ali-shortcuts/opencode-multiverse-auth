// @ts-check
// src/auth/strategies/browser-capture.mjs
//
// Strategy "browser-capture": the primary realistic browser path, for a
// provider without OAuth but with a browser-reachable endpoint that mints
// or returns a token readable by JavaScript.
//
//   1. Start the loopback capture server (one attempt, one state).
//   2. Open the system browser to the loopback helper page, which links
//      to the provider login page and carries the bookmarklet.
//   3. The user logs in normally in their browser.
//   4. The bookmarklet — run on the provider's own page — calls the mint
//      endpoint the way the site's own web client does (credentials
//      included) and posts the minted token to the loopback /capture.
//   5. The strategy resolves with the captured { kind, value }; the
//      orchestrator normalizes, probes and persists it.
//
// The honest limit, stated in the provider's auth block and in the docs:
// if the credential the provider needs is an httpOnly cookie, browser
// JavaScript cannot read it. This strategy does not pretend otherwise:
// it only captures what the mint endpoint returns as JSON. When there is
// no mint endpoint at all, isSupported returns false and the orchestrator
// falls back to manual paste.
//
// The strategy never reads a cookie, never drives the browser, never
// scrapes a page. The transports (openBrowser, startCaptureServer) are
// injected so tests can use deterministic fakes with no real browser and
// no real network.

import { createState } from "../pkce.mjs"
import { openBrowser as realOpenBrowser } from "../browser.mjs"
import { startCaptureServer as realStartCaptureServer } from "../capture-server.mjs"
import { codedError, errorCode, errorMessage, safeErrorMessage } from "../../core/errors.mjs"

const KNOWN_KINDS = new Set(["refresh", "access", "cookie", "email", "oauth"])

/**
 * @param {{ openBrowser?: function(string): Promise<unknown>, startCaptureServer?: function(Object): Promise<import("../../core/types.mjs").CaptureServerHandle> }} [deps]
 * @returns {import("../../core/types.mjs").AuthStrategy}
 */
export function createBrowserCaptureStrategy({
  openBrowser = realOpenBrowser,
  startCaptureServer = realStartCaptureServer
} = {}) {
  /** @type {{ resolve: function(Object): void, reject: function(unknown): void } | null} */
  let pending = null
  /** @type {import("../../core/types.mjs").CaptureServerHandle | null} */
  let server = null

  const strategy = {
    id: "browser-capture",

    /**
     * Supported only when the adapter declares a browser-reachable mint
     * endpoint and a login page. Arena declares none, so this returns
     * false there and the chain moves on to manual paste.
     *
     * @param {import("../../core/types.mjs").SignInProvider} provider
     * @returns {boolean}
     */
    isSupported(provider) {
      const auth = provider?.auth || {}
      return Boolean(auth.tokenMintUrl && auth.loginUrl)
    },

    /**
     * begin({ provider, signal, timeoutMs, log }) -> { kind, value }
     *
     * Opens the helper page in the system browser and waits for the
     * capture. Rejects with a stable code on timeout, cancel, or a bad
     * capture. The credential itself is never in an error message.
     *
     * When the caller is a host that opens the URL itself (the host's
     * authorize flow), pass openBrowser: false and onReady: the strategy
     * then only starts the server and reports the helper URL through
     * onReady({ helperUrl, loginUrl, captureUrl }) instead of opening it.
     *
     * @param {import("../../core/types.mjs").StrategyContext} ctx
     * @returns {Promise<import("../../core/types.mjs").AuthCredential>}
     */
    async begin(ctx) {
      const provider = /** @type {import("../../core/types.mjs").SignInProvider} */ (ctx?.provider || {})
      const auth = provider.auth || {}
      const state = createState()
      const timeoutMs = ctx?.timeoutMs || 300_000

      /** @type {function(Object): void} */
      let resolveCapture = () => {}
      /** @type {function(unknown): void} */
      let rejectCapture = () => {}
      const captured = new Promise((resolve, reject) => {
        resolveCapture = resolve
        rejectCapture = reject
      })
      pending = { resolve: resolveCapture, reject: rejectCapture }

      const onAbort = () => strategy.cancel()
      if (ctx?.signal) {
        if (ctx.signal.aborted) {
          pending = null
          throw codedError("CANCELLED", "Sign-in was cancelled.")
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true })
      }

      try {
        server = await startCaptureServer({
          state,
          timeoutMs,
          onCapture: (/** @type {Object} */ payload) => strategy.onCapture(payload),
          helper: {
            mintUrl: auth.tokenMintUrl,
            mintPath: auth.tokenMintPath || "",
            mintMethod: auth.tokenMintMethod || "POST",
            tokenPath: auth.tokenPath || "data.accessToken",
            providerLabel: provider.id || "the provider"
          },
          log: ctx?.log
        })

        // The host's authorize flow opens the URL itself: it passes
        // openBrowser: false and learns the helper URL through onReady.
        // The action flow (and a direct signIn) opens it here.
        try {
          ctx?.onReady?.({
            helperUrl: server.helperUrl,
            loginUrl: auth.loginUrl || "",
            captureUrl: server.captureUrl
          })
        } catch {}
        if (ctx?.openBrowser !== false) await openBrowser(server.helperUrl)

        const result = await Promise.race([
          captured,
          server.result.then((value) => {
            const outcome = /** @type {{ ok?: boolean, reason?: string }} */ (value)
            if (outcome?.ok) return captured
            const reason = outcome?.reason || ""
            throw codedError(
              reason === "timeout" ? "TIMEOUT" : reason === "access_denied" ? "CANCELLED" : "CAPTURE_FAILED",
              reason === "timeout"
                ? "The browser sign-in timed out. Try again, or use manual paste."
                : reason === "access_denied"
                  ? "The sign-in was cancelled in the browser."
                  : "The browser sign-in did not complete. Try again, or use manual paste."
            )
          })
        ])
        return result
      } finally {
        pending = null
        if (ctx?.signal) ctx.signal.removeEventListener("abort", onAbort)
        try {
          server?.close()
        } catch {}
        server = null
      }
    },

    /**
     * onCapture(payload) -> "captured"
     *
     * Called by the loopback server when a page posts a credential. The
     * payload was already state-checked and size-limited by the server;
     * this only checks the shape. A bad shape throws, which the server
     * answers with a 400 and ends the attempt with "rejected".
     *
     * @param {{ kind?: unknown, value?: unknown }} payload
     */
    onCapture(payload) {
      const kind = typeof payload?.kind === "string" ? payload.kind : ""
      const value = typeof payload?.value === "string" ? payload.value : ""
      if (!KNOWN_KINDS.has(kind) || !value) {
        throw codedError("CAPTURE_INVALID", "The captured credential was not in a recognised shape.")
      }
      if (pending) pending.resolve({ kind, value })
      return "captured"
    },

    cancel() {
      if (pending) {
        pending.reject(codedError("CANCELLED", "Sign-in was cancelled."))
        pending = null
      }
      try {
        server?.close()
      } catch {}
      server = null
    }
  }

  return strategy
}

/**
 * A safe error for a capture failure. The message never contains the
 * captured value.
 *
 * @param {unknown} error
 * @returns {Error}
 */
export function captureError(error) {
  const message = safeErrorMessage(errorMessage(error, "The browser sign-in did not complete."))
  return codedError(errorCode(error) || "CAPTURE_FAILED", message)
}
