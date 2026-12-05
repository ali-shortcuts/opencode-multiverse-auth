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

// keyFor is the account identity the rotated token is filed under. It is a
// hash, so the store never contains the credential it is keyed by.
export function keyFor(providerId, originalValue) {
  return createHash("sha256")
    .update(`${providerId}\0${String(originalValue ?? "")}`)
    .digest("hex")
}

// defaultVaultPath follows the platform's own per-user data location. The
// MAGPIE_MULTIVERSE_VAULT override exists for tests and for users who keep
// their config somewhere unusual.
export function defaultVaultPath(env = process.env) {
  if (env.MAGPIE_MULTIVERSE_VAULT) return env.MAGPIE_MULTIVERSE_VAULT
  // Under a test runner fall back to a temp path: a suite must never read or
  // write a real user's credential store just because a case forgot to point
  // it somewhere. Production never sets these.
  if (env.NODE_ENV === "test" || env.BUN_TEST === "1" || env.VITEST) {
    return join(tmpdir(), `${DIR_NAME}-${process.pid}`, FILE_NAME)
  }
  const home = env.HOME || env.USERPROFILE || homedir()
  if (process.platform === "win32") {
    const base = env.APPDATA || join(home, "AppData", "Roaming")
    return join(base, DIR_NAME, FILE_NAME)
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", DIR_NAME, FILE_NAME)
  }
  const base = env.XDG_CONFIG_HOME || join(home, ".config")
  return join(base, DIR_NAME, FILE_NAME)
}

function readStore(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed && typeof parsed === "object" && parsed.entries ? parsed : { version: 1, entries: {} }
  } catch {
    // A missing, empty or corrupt file all mean the same thing: no rotated
    // tokens yet. Never throw out of here — a bad vault must not break a chat.
    return { version: 1, entries: {} }
  }
}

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
 */
export function openVault({ path = defaultVaultPath(), providerId, log } = {}) {
  return {
    path,

    get(originalValue) {
      if (!originalValue) return ""
      const store = readStore(path)
      const entry = store.entries[keyFor(providerId, originalValue)]
      return typeof entry?.value === "string" ? entry.value : ""
    },

    set(originalValue, rotatedValue) {
      if (!originalValue || !rotatedValue) return false
      if (rotatedValue === originalValue) return false
      try {
        const store = readStore(path)
        const key = keyFor(providerId, originalValue)
        store.entries[key] = { value: rotatedValue, at: Date.now() }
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
        log?.debug?.(`${providerId}: rotated token could not be stored (${error?.code || "error"})`)
        return false
      }
    },

    forget(originalValue) {
      if (!originalValue) return false
      try {
        const store = readStore(path)
        const key = keyFor(providerId, originalValue)
        if (!(key in store.entries)) return false
        delete store.entries[key]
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
export function resolveCredential(vault, originalValue) {
  return vault?.get(originalValue) || originalValue
}
