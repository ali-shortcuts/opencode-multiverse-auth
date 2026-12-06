// @ts-check
// src/auth/host.mjs
//
// The host-facing surface of the two-mode sign-in: the browser method the
// host renders as "Sign in", and the provider actions ("browser-sign-in",
// "sign-in-status").
//
// This module takes the adapter as a parameter and never imports one, so
// the adapters can import it without a cycle (src/auth/index.mjs is the
// module that imports the adapters).
//
// The host's authorize flow (OpenCode 1.x and 2.x) is:
//
//   authorize() -> { url, instructions, callback }
//   the host opens `url` in the browser
//   the host awaits callback(), which resolves with { type: "success", key }
//
// The plugin therefore starts the orchestrator's sign-in in the
// background with openBrowser: false — the host opens the URL — and the
// callback awaits the attempt. The URL the host opens is the loopback
// helper page (browser-capture) or the provider authorize URL
// (browser-oauth), reported through onReady once the server is up.
//
// The action flow is simpler: the user invokes the action, the plugin
// opens the browser itself and waits for the capture, then reports the
// outcome as { ok, message }.

import { createOrchestrator, defaultStrategies } from "./orchestrator.mjs"
import { createBrowserCaptureStrategy } from "./strategies/browser-capture.mjs"
import { createBrowserOAuthStrategy } from "./strategies/browser-oauth.mjs"
import { openVault, defaultVaultPath } from "../core/vault.mjs"
import { codedError, safeErrorMessage } from "../core/errors.mjs"

/**
 * @param {import("../core/types.mjs").AuthAdapter} adapter
 * @param {{ vaultPath?: string, vaultEnabled?: boolean, log?: { debug?: function(...unknown): void } }} [options]
 * @returns {import("../core/types.mjs").VaultHandle | null}
 */
function vaultFor(adapter, options = {}) {
  if (options.vaultEnabled === false) return null
  return openVault({
    providerId: adapter.id,
    path: options.vaultPath || defaultVaultPath(),
    log: options.log
  })
}

/**
 * @param {import("../core/types.mjs").AuthAdapter} adapter
 * @returns {import("../core/types.mjs").SignInProvider}
 */
function providerFor(adapter) {
  return {
    id: String(adapter.id),
    auth: adapter.auth || {},
    probe: (/** @type {import("../core/types.mjs").AuthCredential} */ credential, ctx) =>
      adapter.probeCredential ? adapter.probeCredential(credential, ctx || {}) : Promise.resolve({ ok: false, kind: "error" })
  }
}

/**
 * A shared orchestrator for the action flow, so two action invocations
 * for the same provider share the in-flight sign-in instead of starting
 * two browsers. The authorize flow builds its own per call (it needs a
 * strategy map with the browser opener disabled).
 */
const actionOrchestrator = createOrchestrator({
  persist: async (credential, { provider }) => {
    const vault = vaultFor({ id: provider })
    vault?.capture?.(credential)
  }
})

/**
 * browserAuthorize(adapter, options) -> { url, instructions, callback }
 *
 * The host calls this when the user picks the browser sign-in method.
 * It starts the orchestrator in the background and returns the URL the
 * host should open. callback() resolves with { type: "success", key }
 * (the 1.x sign-in result the host stores) or throws a safe error.
 *
 * The returned `key` is the canonical credential value the adapter's
 * credentialOf understands (a bare JWT for Infinall, a session cookie
 * for Arena) — never a password: an email sign-in is probed first and
 * the minted session is what gets persisted.
 *
 * @param {import("../core/types.mjs").AuthAdapter} adapter
 * @param {{ vaultPath?: string, vaultEnabled?: boolean, log?: { debug?: function(...unknown): void }, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<{ url: string, instructions: string, callback: function(): Promise<Object> }>}
 */
export async function browserAuthorize(adapter, options = {}) {
  const provider = providerFor(adapter)
  const strategies = defaultStrategies()
  // The host opens the URL; the strategies only start the server.
  strategies["browser-capture"] = createBrowserCaptureStrategy({ openBrowser: async () => {} })
  strategies["browser-oauth"] = createBrowserOAuthStrategy({ openBrowser: async () => {} })

  // A provider with no browser strategy has no browser path at all: fail
  // fast with the precise reason instead of starting an attempt whose
  // ready signal will never fire. (Arena: the session cookie is httpOnly
  // and there is no mint endpoint, so nothing can be captured.)
  const declared = Array.isArray(provider.auth.strategies) && provider.auth.strategies.length
    ? provider.auth.strategies
    : ["browser-oauth", "browser-capture", "manual-paste"]
  const hasBrowser = declared.some((id) => {
    if (id !== "browser-oauth" && id !== "browser-capture") return false
    const strategy = strategies[id]
    if (!strategy) return false
    try {
      return strategy.isSupported(provider) !== false
    } catch {
      return false
    }
  })
  if (!hasBrowser) {
    throw new Error(
      `${adapter.label} cannot hand its session to the plugin from the browser: ` +
        `the session cookie is httpOnly and there is no browser-readable sign-in endpoint. ` +
        `Log in at ${provider.auth.loginUrl || "the provider site"} and paste the credential instead.`
    )
  }

  const orchestrator = createOrchestrator({
    strategies,
    persist: async (credential) => {
      const vault = vaultFor(adapter, options)
      vault?.capture?.(credential)
    }
  })

  /** @type {function(Object): void} */
  let readyResolve = () => {}
  /** @type {function(unknown): void} */
  let readyReject = () => {}
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })

  const attempt = orchestrator.signIn(provider, {
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    log: options.log,
    openBrowser: false,
    onReady: (/** @type {Object} */ info) => readyResolve(info)
  })
  // If the attempt fails before the server is up, ready must not hang:
  // the authorize call fails with the attempt's own message.
  attempt.then(
    (result) => {
      if (!result?.ok) {
        readyReject(new Error(safeErrorMessage(result?.message || "The browser sign-in did not complete.")))
      }
    },
    () => readyReject(new Error("The browser sign-in could not start."))
  )

  const info = /** @type {{ helperUrl?: string, authorizeUrl?: string }} */ (await ready)
  const url = info.helperUrl || info.authorizeUrl || provider.auth.loginUrl || ""
  if (!url) {
    throw new Error("This provider has no browser sign-in page. Use manual paste instead.")
  }

  const instructions =
    provider.auth.strategies?.includes("browser-capture")
      ? `Log in to ${adapter.label} in the browser tab that just opened, then run the ` +
        `"Capture ${adapter.label} token" bookmarklet from the helper page ` +
        `(drag it to your bookmarks bar first). The plugin receives the token ` +
        `on this computer only. If the capture does not work, use manual paste instead.`
      : `Log in to ${adapter.label} in the browser tab that just opened. ` +
        `If the sign-in does not complete, use manual paste instead.`

  return {
    url,
    instructions,
    callback: async () => {
      const result = await attempt
      if (!result.ok) {
        throw codedError(result.code || "SIGN_IN_FAILED", safeErrorMessage(result.message || "The browser sign-in did not complete."))
      }
      return { type: "success", key: result.credential?.value || "", kind: result.credential?.kind || "" }
    }
  }
}

/**
 * handleAuthAction(name, { adapter, cfg, log, vaultPath, vaultEnabled })
 *   -> { ok, message, ... }
 *
 * The two provider actions. Anything else is answered here too, with the
 * same "Unknown action" message the registry would have used — the
 * registry never sees it, because the adapter's action handler answers
 * first. Messages never contain a credential.
 *
 * @param {string} name
 * @param {{ adapter: import("../core/types.mjs").AuthAdapter, cfg?: Object, log?: { debug?: function(...unknown): void }, vaultPath?: string, vaultEnabled?: boolean }} ctx
 * @returns {Promise<Object>}
 */
export async function handleAuthAction(name, ctx) {
  const adapter = ctx.adapter
  const providerId = String(adapter.id)

  if (name === "browser-sign-in") {
    const provider = providerFor(adapter)
    const result = await actionOrchestrator.signIn(provider, { log: ctx.log })
    if (result.ok) {
      return { ok: true, message: `Signed in to ${adapter.label}.` }
    }
    if (result.code === "NEEDS_INPUT") {
      return {
        ok: false,
        message:
          `${adapter.label} cannot hand its session to the plugin from the browser ` +
          `(the session cookie is httpOnly). ${result.message}`
      }
    }
    return { ok: false, message: safeErrorMessage(result.message || "The browser sign-in did not complete.") }
  }

  if (name === "sign-in-status") {
    const vault = vaultFor(adapter, ctx)
    const captured = vault?.captured?.()
    if (!captured) {
      return {
        ok: true,
        signedIn: false,
        message: `${adapter.label}: not signed in.`
      }
    }
    const when = captured.at ? new Date(captured.at).toISOString() : ""
    return {
      ok: true,
      signedIn: true,
      lastVerifiedAt: captured.at || 0,
      message: when
        ? `${adapter.label}: signed in (last verified ${when}).`
        : `${adapter.label}: signed in.`
    }
  }

  // Anything else is unknown here too: the registry never sees it, so
  // this answers with the same message the registry would have used.
  return { ok: false, message: `Unknown action: ${name}` }
}
