// @ts-check
// src/auth/index.mjs
//
// The public sign-in API: signIn, signOut, status.
//
//   signIn(providerId, options)  two-mode sign-in for one provider.
//   signOut(providerId, options) forget what the plugin stored itself.
//   status(providerId, options)  the UI state for the provider.
//
// signIn tries the provider's declared strategies in order (see
// orchestrator.mjs) and returns a result object — never a credential in
// an error, never a throw for a failed sign-in. The credential is
// persisted twice: the host stores what it was given (auth.json), and
// the plugin keeps the captured credential in the vault, so the loader
// can fall back to it when the host provides none.
//
// The live browser sign-in cannot be verified from a machine without the
// user's browser: the user logs in on arena.ai / app.infinall.ai and the
// credential reaches the loopback server. That path is implemented and
// tested with injected transports; its live behaviour needs the owner's
// test.

import { createOrchestrator, defaultStrategies } from "./orchestrator.mjs"
import { infinallAdapter } from "../adapters/infinall.mjs"
import { arenaAdapter } from "../adapters/arena.mjs"
import { openVault, defaultVaultPath } from "../core/vault.mjs"

/** @type {Record<string, import("../core/types.mjs").AuthAdapter>} */
const ADAPTERS = {
  infinall: infinallAdapter,
  arena: arenaAdapter
}

/**
 * @param {string} providerId
 * @returns {import("../core/types.mjs").SignInProvider | null}
 */
export function providerFor(providerId) {
  const adapter = ADAPTERS[providerId]
  if (!adapter) return null
  return {
    id: String(adapter.id),
    auth: adapter.auth || {},
    probe: (/** @type {import("../core/types.mjs").AuthCredential} */ credential, ctx) =>
      adapter.probeCredential ? adapter.probeCredential(credential, ctx || {}) : Promise.resolve({ ok: false, kind: "error" })
  }
}

/**
 * @param {string} providerId
 * @param {{ vault?: object | false, vaultPath?: string, log?: { debug?: function(...unknown): void } }} [options]
 * @returns {import("../core/types.mjs").VaultHandle | null}
 */
export function vaultFor(providerId, options = {}) {
  if (options.vault === false) return null
  if (options.vault) return /** @type {import("../core/types.mjs").VaultHandle} */ (options.vault)
  return openVault({ providerId, path: options.vaultPath || defaultVaultPath(), log: options.log })
}

const orchestrator = createOrchestrator({
  strategies: defaultStrategies(),
  persist: async (credential, { provider }) => {
    const vault = vaultFor(provider)
    vault?.capture?.(credential)
  }
})

/**
 * signIn(providerId, options) -> the orchestrator result.
 *
 * options: { input?, signal?, headless?, onState?, timeoutMs?, log? }
 * input is the pasted credential for the manual-paste strategy; the
 * browser strategies ignore it.
 *
 * @param {string} providerId
 * @param {{ input?: unknown, signal?: AbortSignal, headless?: boolean, onState?: function(object): void, timeoutMs?: number, log?: { debug?: function(...unknown): void } }} [options]
 */
export async function signIn(providerId, options = {}) {
  const provider = providerFor(providerId)
  if (!provider) {
    return {
      ok: false,
      code: "UNKNOWN_PROVIDER",
      message: `Unknown provider: ${providerId}.`,
      state: "error"
    }
  }
  return orchestrator.signIn(provider, options)
}

/**
 * signOut(providerId, options) -> { ok, forgotten, state }
 *
 * Forgets the captured credential the plugin stored in the vault. The
 * host's own auth.json is the host's to clear.
 *
 * @param {string} providerId
 * @param {{ vault?: object | false, vaultPath?: string, log?: { debug?: function(...unknown): void } }} [options]
 */
export async function signOut(providerId, options = {}) {
  const vault = vaultFor(providerId, options)
  return orchestrator.signOut(providerId, {
    forget: () => (vault ? vault.forgetCaptured() : false)
  })
}

/**
 * status(providerId, options) -> { provider, state, signedIn, lastVerifiedAt, kind }
 *
 * The plugin's own record: the last sign-in it performed, plus whether
 * the vault holds a captured credential for the provider. The host's
 * auth.json is the source of truth for whether the host is signed in;
 * this reports what the plugin knows.
 *
 * @param {string} providerId
 * @param {{ vault?: object | false, vaultPath?: string, log?: { debug?: function(...unknown): void } }} [options]
 */
export function status(providerId, options = {}) {
  const vault = vaultFor(providerId, options)
  return orchestrator.status(providerId, { hasCaptured: Boolean(vault?.captured?.()) })
}

export { createOrchestrator, defaultStrategies }
