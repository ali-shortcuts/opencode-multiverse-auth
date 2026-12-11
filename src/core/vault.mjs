// @ts-check
// src/core/vault.mjs
//
// Durable storage for a rotated refresh token.
//
// The problem this solves: both lanes sit behind rotating refresh tokens.
// Infinall hands a new `refresh_token` cookie back on /auth/refresh; Supabase
// hands a new `refresh_token` back in the grant response. The old token stops
// working the moment the new one is minted. The plugin keeps the new one in
// memory (account.state), which is fine for the life of the process — but a
// restarted magpie starts from auth.json, which still holds the token the user
// pasted, and that one is now dead. The user is told to sign in again, which
// is avoidable.
//
// The fix is a small store keyed by the account's *original* credential. The
// original credential is the stable identity here: it is what auth.json holds,
// so it survives a restart and keys the rotated value across restarts. The
// store is:
//
//   - outside the repository and outside auth.json
//   - 0600 on Unix, in a 0700 directory
//   - written atomically (temp file, then rename)
//   - never logged: values are only ever put in, never read back into a log
//
// It holds tokens, so it is deliberately small and dependency-free, and it
// has an off switch (vault: false) for users who would rather re-sign-in
// after a restart than keep a second copy of a credential on disk.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from "node:fs"
import { createHash } from "node:crypto"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const DIR_NAME = "opencode-multiverse-auth"
const FILE_NAME = "rotated.json"

// The store is bounded: a host that switches accounts a lot must not grow a
// file forever. 64 accounts is far past what a single person signs into.
const MAX_ENTRIES = 64

// A browser sign-in can capture at most one credential per provider, and
// there are two providers. 16 is headroom, not a limit anyone will hit.
const MAX_CAPTURED = 16

// Schema version 2 adds the `captured` namespace (see below). A version 1
// store reads as-is — its rotated entries are preserved — and is upgraded
// to version 2 on the next write, so existing users are never forced to
// re-authenticate by the migration.
const CURRENT_VERSION = 2

/**
 * The rotated-token store on disk: a version and a map from the account
 * identity hash to the rotated value and when it was stored.
 *
 * Version 2 adds `captured`: the most recent credential a browser sign-in
 * captured for each provider, keyed by provider id. The host normally
 * persists the credential it was given (auth.json), so the loader does not
 * need this — but a host that does not persist it would otherwise lose the
 * sign-in on restart. The captured namespace is that safety net: the
 * loader falls back to it when the host provides no credential at all.
 * One entry per provider, capped at MAX_CAPTURED.
 *
 * @typedef {Object} VaultStore
 * @property {number} version
 * @property {Record<string, { value: string, at: number }>} entries
 * @property {Record<string, { kind: string, value: string, at: number }>} captured
 */

/**
 * @param {string} providerId
 * @param {unknown} originalValue
 * @returns {string}
 */
// keyFor is the account identity the rotated token is filed under. It is a
// hash, so the store never contains the credential it is keyed by.
export function keyFor(providerId, originalValue) {
  return createHash("sha256")
    .update(`${providerId}\0${String(originalValue ?? "")}`)
    .digest("hex")
}

// defaultVaultPath follows the platform's own per-user data location.
// Windows only: the vault lives under %APPDATA% on Windows 10/11.
// macOS support was removed: on darwin it fails closed instead of silently
// storing a credential under a Unix fallback path. The Linux fallback is
// the development/CI path only, not a supported product platform.
// The MAGPIE_MULTIVERSE_VAULT override exists for tests and for users who keep
// their config somewhere unusual.
/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {string}
 */
export function defaultVaultPath(env = process.env, platform = process.platform) {
  if (env.MAGPIE_MULTIVERSE_VAULT) return env.MAGPIE_MULTIVERSE_VAULT
  // Under a test runner fall back to a temp path: a suite must never read or
  // write a real user's credential store just because a case forgot to point
  // it somewhere. Production never sets these.
  if (env.NODE_ENV === "test" || env.BUN_TEST === "1" || env.VITEST) {
    return join(tmpdir(), `${DIR_NAME}-${process.pid}`, FILE_NAME)
  }
  const home = env.HOME || env.USERPROFILE || homedir()
  if (platform === "win32") {
    const base = env.APPDATA || join(home, "AppData", "Roaming")
    return join(base, DIR_NAME, FILE_NAME)
  }
  if (platform === "darwin") {
    throw new Error("opencode-multiverse-auth supports Windows only; no vault location on macOS.")
  }
  const base = env.XDG_CONFIG_HOME || join(home, ".config")
  return join(base, DIR_NAME, FILE_NAME)
}

/**
 * @param {string} file
 * @returns {VaultStore}
 */
function readStore(file) {
  try {
    const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(file, "utf8")))
    const entries = /** @type {Record<string, { value: string, at: number }>} */ (parsed.entries || {})
    if (!parsed || typeof parsed !== "object" || !parsed.entries) return { version: CURRENT_VERSION, entries: {}, captured: {} }
    const captured =
      parsed.captured && typeof parsed.captured === "object"
        ? /** @type {Record<string, { kind: string, value: string, at: number }>} */ (parsed.captured)
        : {}
    const version = parsed.version === 1 ? 1 : CURRENT_VERSION
    return { version, entries, captured }
  } catch {
    // A missing, empty or corrupt file all mean the same thing: no rotated
    // tokens yet. Never throw out of here — a bad vault must not break a chat.
    return { version: CURRENT_VERSION, entries: {}, captured: {} }
  }
}

/**
 * Migrate a store to the current schema. Version 1 stores keep their
 * rotated entries and gain an empty `captured` namespace; nothing else
 * changes, so no user is forced to re-authenticate.
 *
 * @param {VaultStore} store
 * @returns {VaultStore}
 */
function migrateStore(store) {
  if (store.version === CURRENT_VERSION && store.captured) return store
  return { version: CURRENT_VERSION, entries: store.entries || {}, captured: store.captured || {} }
}

/**
 * @param {string} file
 * @param {VaultStore} store
 */
function writeStore(file, store) {
  const dir = join(file, "..")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${FILE_NAME}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 })
    // rename is atomic on every platform Node supports, so a crash mid-write
    // leaves the old file intact rather than a half-written one.
    renameSync(tmp, file)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {}
    throw error
  }
  // An existing file keeps its old mode through rename on some platforms;
  // set it explicitly. Windows ignores POSIX modes, which is fine.
  try {
    chmodSync(file, 0o600)
  } catch {}
}

/**
 * Opens the rotated-token store. Every method swallows filesystem errors and
 * reports failure by returning falsy: a vault problem degrades to "sign in
 * again", never to "the chat crashes".
 *
 * @param {{ path?: string, providerId?: string, log?: { debug?: function(...unknown): void } }} [options]
 * @returns {{ path: string, get: function(unknown): string, set: function(unknown, unknown): boolean, forget: function(unknown): boolean, capture: function({ kind: string, value: string }): boolean, captured: function(): ({ kind: string, value: string, at: number } | null), forgetCaptured: function(): boolean }}
 */
export function openVault({ path = defaultVaultPath(), providerId = "", log } = {}) {
  return {
    path,

    /** @param {unknown} originalValue */
    get(originalValue) {
      if (!originalValue) return ""
      const store = readStore(path)
      const entry = store.entries[keyFor(providerId, originalValue)]
      return typeof entry?.value === "string" ? entry.value : ""
    },

    /** @param {unknown} originalValue @param {unknown} rotatedValue */
    set(originalValue, rotatedValue) {
      if (!originalValue || !rotatedValue) return false
      if (rotatedValue === originalValue) return false
      try {
        const store = migrateStore(readStore(path))
        const key = keyFor(providerId, originalValue)
        store.entries[key] = { value: String(rotatedValue), at: Date.now() }
        const keys = Object.keys(store.entries)
        if (keys.length > MAX_ENTRIES) {
          keys
            .sort((a, b) => (store.entries[a].at || 0) - (store.entries[b].at || 0))
            .slice(0, keys.length - MAX_ENTRIES)
            .forEach((old) => delete store.entries[old])
        }
        writeStore(path, store)
        log?.debug?.(`${providerId}: rotated token stored`)
        return true
      } catch (error) {
        // A read-only home or a locked file must not take the session down.
        const code = error && typeof error === "object" ? /** @type {Record<string, unknown>} */ (error).code : "error"
        log?.debug?.(`${providerId}: rotated token could not be stored (${code || "error"})`)
        return false
      }
    },

    /** @param {unknown} originalValue */
    forget(originalValue) {
      if (!originalValue) return false
      try {
        const store = migrateStore(readStore(path))
        const key = keyFor(providerId, originalValue)
        if (!(key in store.entries)) return false
        delete store.entries[key]
        writeStore(path, store)
        return true
      } catch {
        return false
      }
    },

    /**
     * Store the credential a browser sign-in just captured, keyed by
     * provider id. One entry per provider; the value is the canonical
     * credential the orchestrator persisted (kind + value), never the raw
     * paste. A vault problem degrades to "sign in again", never to a crash.
     *
     * @param {{ kind: string, value: string }} credential
     * @returns {boolean}
     */
    capture(credential) {
      if (!credential || typeof credential.value !== "string" || !credential.value) return false
      try {
        const store = migrateStore(readStore(path))
        store.captured[providerId] = {
          kind: String(credential.kind || "access"),
          value: credential.value,
          at: Date.now()
        }
        const keys = Object.keys(store.captured)
        if (keys.length > MAX_CAPTURED) {
          keys
            .sort((a, b) => (store.captured[a].at || 0) - (store.captured[b].at || 0))
            .slice(0, keys.length - MAX_CAPTURED)
            .forEach((old) => delete store.captured[old])
        }
        writeStore(path, store)
        return true
      } catch {
        return false
      }
    },

    /**
     * The most recent captured credential for this provider, or null.
     * The loader falls back to this when the host provides no credential.
     *
     * @returns {{ kind: string, value: string, at: number } | null}
     */
    captured() {
      try {
        const store = readStore(path)
        const entry = store.captured?.[providerId]
        if (!entry || typeof entry.value !== "string" || !entry.value) return null
        return { kind: String(entry.kind || "access"), value: entry.value, at: entry.at || 0 }
      } catch {
        return null
      }
    },

    /** Forget the captured credential for this provider. @returns {boolean} */
    forgetCaptured() {
      try {
        const store = migrateStore(readStore(path))
        if (!(providerId in store.captured)) return false
        delete store.captured[providerId]
        writeStore(path, store)
        return true
      } catch {
        return false
      }
    }
  }
}

// resolveCredential picks the value a lane should actually use: the rotated
// token when one is on disk, otherwise what auth.json gave us.
/**
 * @param {{ get: function(unknown): string } | null | undefined} vault
 * @param {unknown} originalValue
 * @returns {unknown}
 */
export function resolveCredential(vault, originalValue) {
  return vault?.get(originalValue) || originalValue
}
