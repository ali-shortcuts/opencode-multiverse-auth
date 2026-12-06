// @ts-check
// src/auth/orchestrator.mjs
//
// The sign-in state machine. The only public entry is signIn(providerId,
// options); everything else is a strategy the provider declared.
//
//   idle -> selecting -> launching -> awaiting-capture -> validating ->
//   persisting -> ready
//                       \-> fallback (next strategy) -> ... -> error
//                       \-> challenge (fail closed, no fallback)
//                       \-> timeout / cancelled / error
//
// Rules the machine enforces:
//
//   - Strategies come from the provider's auth block, in the order it
//     declares them. Nothing is hard-coded here: adding a provider or a
//     method must not require changing this file.
//   - The first success wins; a recoverable failure falls back to the
//     next strategy and finally to manual paste.
//   - A challenge fails closed immediately: no other strategy is tried,
//     because a provider that wants extra verification will want it from
//     every path.
//   - signIn is idempotent per provider: a second call while one is in
//     flight returns the same promise, it does not start a second browser.
//   - Cancellable via AbortSignal at every step; the in-flight strategy's
//     cancel() is invoked and the loopback server is closed.
//   - No state transition, error or status ever contains a credential:
//     onState receives { provider, state, code, message } only.

import { safeNormalize } from "./normalize.mjs"
import { validateCredential } from "./validate.mjs"
import { createManualPasteStrategy } from "./strategies/manual-paste.mjs"
import { createEnvFileStrategy } from "./strategies/env-file.mjs"
import { createBrowserCaptureStrategy } from "./strategies/browser-capture.mjs"
import { createBrowserOAuthStrategy } from "./strategies/browser-oauth.mjs"
import { errorCode, errorMessage, safeErrorMessage } from "../core/errors.mjs"

export const STATES = [
  "idle",
  "selecting",
  "launching",
  "awaiting-capture",
  "validating",
  "persisting",
  "ready",
  "fallback",
  "challenge",
  "timeout",
  "cancelled",
  "error"
]

const BROWSER_STRATEGIES = new Set(["browser-oauth", "browser-capture"])
const DEFAULT_ORDER = ["browser-oauth", "browser-capture", "manual-paste"]

/**
 * The default strategy set, wired to the real transports. Tests inject
 * their own map.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, import("../core/types.mjs").AuthStrategy>}
 */
export function defaultStrategies(env = process.env) {
  return {
    "browser-oauth": createBrowserOAuthStrategy(),
    "browser-capture": createBrowserCaptureStrategy(),
    "manual-paste": createManualPasteStrategy(),
    "env-file": createEnvFileStrategy(env)
  }
}

/**
 * createOrchestrator({ strategies, persist, log }) -> { signIn, signOut, status }
 *
 * persist(credential, { provider }) stores a validated credential. The
 * default is a no-op: the host persists the credential it was given
 * (auth.json). Pass a vault-backed persist to also keep the captured
 * credential in the vault, so the loader can fall back to it when the
 * host provides none.
 *
 * @param {{ strategies?: Record<string, import("../core/types.mjs").AuthStrategy>, persist?: (function(import("../core/types.mjs").AuthCredential, { provider: string }): unknown) | null, log?: { debug?: function(...unknown): void } | null }} [deps]
 * @returns {{ signIn: function(import("../core/types.mjs").SignInProvider, Object): Promise<import("../core/types.mjs").SignInResult>, signOut: function(string, Object): Promise<Object>, status: function(string, Object): Object }}
 */
export function createOrchestrator({ strategies = defaultStrategies(), persist = null, log = null } = {}) {
  const inFlight = new Map()
  const lastSignIn = new Map()

  /**
   * @param {(function(Object): void) | undefined} onState
   * @param {string} providerId
   * @param {string} state
   * @param {Object} [extra]
   */
  function emit(onState, providerId, state, extra = {}) {
    try {
      onState?.({ provider: providerId, state, ...extra })
    } catch {}
  }

  /**
   * signIn(provider, options) -> result
   *
   * provider: { id, auth: { strategies, loginUrl, ... }, probe? }
   * options: { input?, env?, signal?, headless?, onState?, timeoutMs?, log?,
   *   openBrowser?, onReady? }
   * openBrowser: false means the caller opens the URL itself (the host's
   * authorize flow) — the strategy then only starts the server and reports
   * the URL through onReady. onReady(info) fires once the server is up,
   * with { helperUrl | authorizeUrl, loginUrl, captureUrl | callbackUrl }.
   *
   * @param {import("../core/types.mjs").SignInProvider} provider
   * @param {{ input?: unknown, env?: Record<string, string | undefined>, signal?: AbortSignal, headless?: boolean, onState?: function(Object): void, timeoutMs?: number, log?: { debug?: function(...unknown): void }, openBrowser?: boolean, onReady?: function(Object): void }} [options]
   * @returns {Promise<import("../core/types.mjs").SignInResult>}
   */
  function signIn(provider, options = {}) {
    const providerId = String(provider?.id || "")
    if (!providerId) {
      return Promise.resolve({
        ok: false,
        code: "UNKNOWN_PROVIDER",
        message: "No provider was given.",
        state: "error"
      })
    }
    if (inFlight.has(providerId)) return inFlight.get(providerId)

    const attempt = runAttempt(provider, options)
    inFlight.set(providerId, attempt)
    attempt.finally(() => {
      if (inFlight.get(providerId) === attempt) inFlight.delete(providerId)
    })
    return attempt
  }

  /**
   * @param {import("../core/types.mjs").SignInProvider} provider
   * @param {{ input?: unknown, env?: Record<string, string | undefined>, signal?: AbortSignal, headless?: boolean, onState?: function(Object): void, timeoutMs?: number, log?: { debug?: function(...unknown): void }, openBrowser?: boolean, onReady?: function(Object): void }} options
   * @returns {Promise<import("../core/types.mjs").SignInResult>}
   */
  async function runAttempt(provider, options) {
    const providerId = String(provider.id)
    const onState = options.onState
    const signal = options.signal
    const env = options.env || process.env
    const timeoutMs = options.timeoutMs || 300_000

    emit(onState, providerId, "selecting")

    const declared = Array.isArray(provider.auth?.strategies) && provider.auth.strategies.length
      ? provider.auth.strategies
      : DEFAULT_ORDER
    const order = declared.filter((/** @type {string} */ id) => {
      const strategy = strategies[id]
      if (!strategy) return false
      if (options.headless && BROWSER_STRATEGIES.has(id)) return false
      try {
        return strategy.isSupported(provider, env) !== false
      } catch {
        return false
      }
    })

    if (!order.length) {
      const result = {
        ok: false,
        code: "NO_STRATEGY",
        message: `No sign-in method is available for ${providerId}. Paste the credential manually.`,
        state: "error"
      }
      emit(onState, providerId, "error", { code: result.code, message: result.message })
      return result
    }

    /** @type {import("../core/types.mjs").AuthStrategy | null} */
    let current = null
    const onAbort = () => {
      try {
        current?.cancel?.()
      } catch {}
    }
    if (signal) {
      if (signal.aborted) {
        return { ok: false, code: "CANCELLED", message: "Sign-in was cancelled.", state: "cancelled" }
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }

    let lastFailure = null
    let needsInput = false

    try {
      for (const id of order) {
        const strategy = strategies[id]
        const isBrowser = BROWSER_STRATEGIES.has(id)
        emit(onState, providerId, "launching", { strategy: id })
        current = strategy

        let raw
        try {
          raw = await strategy.begin({
            provider,
            env,
            signal,
            timeoutMs,
            log: options.log || log,
            input: options.input,
            openBrowser: options.openBrowser,
            onReady: options.onReady,
            onState: (/** @type {string} */ state) => emit(onState, providerId, state, { strategy: id })
          })
        } catch (error) {
          if (signal?.aborted || errorCode(error) === "CANCELLED") {
            return { ok: false, code: "CANCELLED", message: "Sign-in was cancelled.", state: "cancelled" }
          }
          lastFailure = {
            code: errorCode(error) || "STRATEGY_FAILED",
            message: errorMessage(error, "That sign-in method did not complete.")
          }
          emit(onState, providerId, "fallback", { strategy: id, ...lastFailure })
          continue
        } finally {
          current = null
        }

        if (raw && typeof raw === "object" && /** @type {Record<string, unknown>} */ (raw).needsInput) {
          needsInput = true
          emit(onState, providerId, "fallback", { strategy: id, code: "NEEDS_INPUT" })
          continue
        }

        emit(onState, providerId, "validating", { strategy: id })
        const normalized = safeNormalize(providerId, raw)
        if (!normalized.ok) {
          lastFailure = { code: normalized.code, message: normalized.message }
          emit(onState, providerId, "fallback", { strategy: id, ...lastFailure })
          continue
        }
        const credential = normalized.credential

        const probe = provider.probe
        if (typeof probe !== "function") {
          // No probe declared: the credential is accepted as-is. The
          // adapter's own session/refresh will reject it on first use.
          // (Both current adapters declare a probe.)
          return finishSuccess(providerId, credential, 0, onState)
        }
        const validated = await validateCredential(credential, { probe, signal })
        if (!validated.ok) {
          if (validated.code === "CHALLENGE") {
            const result = { ok: false, code: "CHALLENGE", message: validated.message, state: "challenge" }
            emit(onState, providerId, "challenge", { code: "CHALLENGE", message: validated.message })
            return result
          }
          if (validated.code === "CANCELLED") {
            return { ok: false, code: "CANCELLED", message: "Sign-in was cancelled.", state: "cancelled" }
          }
          lastFailure = { code: validated.code, message: validated.message }
          emit(onState, providerId, "fallback", { strategy: id, ...lastFailure })
          continue
        }

        return finishSuccess(
          providerId,
          /** @type {import("../core/types.mjs").AuthCredential} */ (validated.credential),
          validated.lastVerifiedAt,
          onState
        )
      }

      if (needsInput) {
        const result = {
          ok: false,
          code: "NEEDS_INPUT",
          message:
            `Sign in to ${providerId} in your browser, then paste the credential ` +
            `(the refresh_token cookie, a Cookie header, or a credential.json export).`,
          state: "error",
          needsInput: true
        }
        emit(onState, providerId, "error", { code: result.code, message: result.message })
        return result
      }

      const code = lastFailure?.code || "SIGN_IN_FAILED"
      const result = {
        ok: false,
        code,
        message: lastFailure?.message || "The sign-in did not complete.",
        state: code === "TIMEOUT" ? "timeout" : "error"
      }
      emit(onState, providerId, result.state, { code, message: result.message })
      return result
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort)
    }
  }

  /**
   * @param {string} providerId
   * @param {import("../core/types.mjs").AuthCredential} credential
   * @param {number} [lastVerifiedAt]
   * @param {function(Object): void} [onState]
   * @returns {Promise<import("../core/types.mjs").SignInResult>}
   */
  async function finishSuccess(providerId, credential, lastVerifiedAt, onState) {
    emit(onState, providerId, "persisting")
    if (persist) {
      try {
        await persist(credential, { provider: providerId })
      } catch {
        // Persistence is best-effort: the host still holds the credential
        // it was given, so a vault failure must not fail the sign-in.
      }
    }
    const verifiedAt = lastVerifiedAt || Date.now()
    lastSignIn.set(providerId, { state: "ready", lastVerifiedAt: verifiedAt, kind: credential.kind })
    emit(onState, providerId, "ready")
    return { ok: true, credential, lastVerifiedAt: verifiedAt, state: "ready" }
  }

  /**
   * signOut(providerId, { forget }) -> { ok, forgotten }
   *
   * forget is an injected function that removes the provider's stored
   * credential (the vault's forgetCaptured by default in index.mjs). The
   * host's own auth.json is the host's to clear — this only clears what
   * the plugin stored itself.
   *
   * @param {string} providerId
   * @param {{ forget?: function(string): unknown }} [options]
   */
  async function signOut(providerId, options = {}) {
    const id = String(providerId || "")
    let forgotten = false
    if (options.forget) {
      try {
        forgotten = Boolean(await options.forget(id))
      } catch {
        forgotten = false
      }
    }
    lastSignIn.delete(id)
    return { ok: true, forgotten, state: "idle" }
  }

  /**
   * status(providerId, { hasCaptured }) -> the UI state for the provider.
   * hasCaptured is injected by the caller (the vault's captured()): the
   * orchestrator does not open the vault itself.
   *
   * @param {string} providerId
   * @param {{ hasCaptured?: boolean }} [options]
   */
  function status(providerId, options = {}) {
    const id = String(providerId || "")
    const last = lastSignIn.get(id)
    const inFlightNow = inFlight.has(id)
    return {
      provider: id,
      state: inFlightNow ? "awaiting-capture" : last?.state || "idle",
      signedIn: Boolean(last?.state === "ready" || options.hasCaptured),
      lastVerifiedAt: last?.lastVerifiedAt || 0,
      kind: last?.kind || ""
    }
  }

  return { signIn, signOut, status }
}
