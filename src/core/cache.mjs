export function fingerprint(token) {
  let hash = 0x811c9dc5
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16)
}

export function createCache() {
  const values = new Map()
  const inflight = new Map()

  return {
    async resolve(key, ttlMs, loader) {
      const hit = values.get(key)
      if (hit && hit.expires > Date.now()) return hit.value

      const running = inflight.get(key)
      if (running) return running

      const promise = (async () => {
        try {
          const value = await loader()
          if (ttlMs > 0) {
            values.set(key, { value, expires: Date.now() + ttlMs })
          }
          return value
        } finally {
          inflight.delete(key)
        }
      })()

      inflight.set(key, promise)
      return promise
    },

    invalidate(key) {
      values.delete(key)
    },

    clear() {
      values.clear()
      inflight.clear()
    }
  }
}

export function createBreaker({ threshold = 3, coolDownMs = 60_000 } = {}) {
  const state = new Map()

  return {
    isOpen(key) {
      const entry = state.get(key)
      if (!entry || entry.failures < threshold) return false
      if (Date.now() - entry.openedAt > coolDownMs) {
        state.delete(key)
        return false
      }
      return true
    },

    recordSuccess(key) {
      state.delete(key)
    },

    recordFailure(key) {
      const entry = state.get(key) || { failures: 0, openedAt: 0 }
      entry.failures += 1
      entry.openedAt = Date.now()
      state.set(key, entry)
    }
  }
}
