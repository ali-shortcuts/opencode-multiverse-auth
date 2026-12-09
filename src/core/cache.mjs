// @ts-check
// src/core/cache.mjs — identity, cache and circuit breaker.
//
// Two different hashes live here on purpose, and they must not be confused:
//
//   fingerprint()  — a fast 32-bit FNV-1a. It is ONLY for non-security
//                    identifiers (a chat-completion id, a conversation
//                    hash-chain inside one account's own state). It is NOT
//                    collision-resistant and must never key account state:
//                    two different credentials can share one 32-bit value,
//                    and sharing an account context between credentials
//                    breaks the isolation the plugin promises.
//
//   credentialIdentity() — SHA-256 over a canonicalised credential plus
//                    the provider id. This is the ONLY key for account,
//                    transport, cache and circuit-breaker state. The full
//                    64-hex digest is the Map key; the 12-char prefix is a
//                    diagnostic label only, never a key.

import { createHash } from "node:crypto"

/** @param {string} token */
export function fingerprint(token) {
  let hash = 0x811c9dc5
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16)
}

// Deterministic canonical form for a credential, so the same credential
// always hashes the same way regardless of key order or paste format.
// Strings pass through unchanged; objects are serialised with sorted keys,
// recursively, so {a:1,b:2} and {b:2,a:1} are the same credential.
/**
 * @param {unknown} credential
 * @returns {string}
 */
export function canonicalCredential(credential) {
  if (typeof credential === "string") return credential
  if (credential == null) return ""
  if (typeof credential !== "object") return String(credential)
  const seen = new Set()
  /** @param {unknown} value @returns {string} */
  const write = (value) => {
    if (value == null) return "null"
    if (typeof value !== "object") return JSON.stringify(value)
    if (seen.has(value)) return '"[circular]"'
    seen.add(value)
    if (Array.isArray(value)) return `[${value.map(write).join(",")}]`
    const obj = /** @type {Record<string, unknown>} */ (value)
    const keys = Object.keys(obj).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${write(obj[k])}`).join(",")}}`
  }
  return write(credential)
}

// credentialIdentity(providerId, credential) -> 64-hex SHA-256 digest.
//
// The digest input is `${providerId}\0${canonical}`: the provider id is
// part of the hash, so the same pasted value under two providers can never
// share an account context. The scheme matches vault.keyFor(providerId,
// originalValue) for a bare string credential, so the vault and the
// registry agree on what "this credential" means — and the vault itself is
// untouched, so every stored rotated token keeps working (no migration).
/**
 * @param {string} providerId
 * @param {unknown} credential
 * @returns {string}
 */
export function credentialIdentity(providerId, credential) {
  return createHash("sha256")
    .update(`${String(providerId ?? "")}\0${canonicalCredential(credential)}`)
    .digest("hex")
}

// credentialIdentityShort(...) -> first 12 hex chars. A diagnostic label
// only: safe to show in a log line, never to use as a Map key.
/**
 * @param {string} providerId
 * @param {unknown} credential
 * @returns {string}
 */
export function credentialIdentityShort(providerId, credential) {
  return credentialIdentity(providerId, credential).slice(0, 12)
}

/**
 * @returns {{ resolve: function(string, number, function(): Promise<unknown>): Promise<unknown>, invalidate: function(string): void, clear: function(): void }}
 */
export function createCache({ maxEntries = 256, clock = Date.now } = {}) {
  const values = new Map()
  const inflight = new Map()

  function trim() {
    const now = clock()
    for (const [key, entry] of values) {
      if (entry.expires <= now) values.delete(key)
    }
    while (values.size > Math.max(1, maxEntries)) {
      values.delete(values.keys().next().value)
    }
  }

  return {
    /** @param {string} key @param {number} ttlMs @param {function(): Promise<unknown>} loader */
    async resolve(key, ttlMs, loader) {
      const hit = values.get(key)
      if (hit && hit.expires > clock()) {
        values.delete(key)
        values.set(key, hit)
        return hit.value
      }
      if (hit) values.delete(key)

      const running = inflight.get(key)
      if (running) return running

      const promise = (async () => {
        try {
          const value = await loader()
          if (ttlMs > 0) {
            values.delete(key)
            values.set(key, { value, expires: clock() + ttlMs })
            trim()
          }
          return value
        } finally {
          inflight.delete(key)
        }
      })()

      inflight.set(key, promise)
      return promise
    },

    /** @param {string} key */
    invalidate(key) {
      values.delete(key)
    },

    clear() {
      values.clear()
      inflight.clear()
    }
  }
}

/**
 * @param {{ threshold?: number, coolDownMs?: number, clock?: function(): number }} [options]
 * @returns {{ isOpen: function(string): boolean, recordSuccess: function(string): void, recordFailure: function(string): void }}
 */
export function createBreaker({ threshold = 3, coolDownMs = 60_000, clock = Date.now } = {}) {
  const state = new Map()

  return {
    /** @param {string} key */
    isOpen(key) {
      const entry = state.get(key)
      if (!entry || entry.failures < threshold) return false
      if (clock() - entry.openedAt > coolDownMs) {
        if (entry.halfOpen) return true
        entry.halfOpen = true
        state.set(key, entry)
        return false
      }
      return true
    },

    /** @param {string} key */
    recordSuccess(key) {
      state.delete(key)
    },

    /** @param {string} key */
    recordFailure(key) {
      const entry = state.get(key) || { failures: 0, openedAt: 0 }
      entry.failures += 1
      entry.openedAt = clock()
      entry.halfOpen = false
      state.set(key, entry)
    }
  }
}
