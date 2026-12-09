import { createHash } from "node:crypto"

// One ledger per bridge account. Only digests and delivery states are kept;
// saving a response for replay would deliver the tool calls a second time.
export function createToolReplayLedger({ capacity = 256, ttlMs = 10 * 60_000, now = Date.now } = {}) {
  const entries = new Map()
  return {
    reserve(scope, key) {
      const time = now()
      for (const [id, record] of entries) {
        if (record.expiresAt !== null && record.expiresAt <= time) entries.delete(id)
      }
      const id = createHash("sha256").update(JSON.stringify([scope, key])).digest("hex")
      const prior = entries.get(id)
      if (prior) return { state: prior.expiresAt === null ? "in-flight" : "issued" }
      // Never evict a live reservation to make room; doing so could allow a
      // second delivery while the first request is still being processed.
      if (entries.size >= capacity) return { state: "full" }
      const record = { expiresAt: null }
      entries.set(id, record)
      let finished = false
      return {
        state: "reserved",
        finish(issued) {
          if (finished) return
          finished = true
          if (issued) record.expiresAt = now() + ttlMs
          else entries.delete(id)
        }
      }
    }
  }
}
