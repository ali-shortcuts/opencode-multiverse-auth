// @ts-check
// src/core/uuid7.mjs — time-ordered UUIDs (RFC 9562 version 7).
//
// arena.ai identifies every conversation and message with a UUIDv7 whose
// embedded millisecond timestamp must move forward monotonically inside one
// client session, so the generator never hands out the same or an earlier
// timestamp twice in this process.

let lastMs = 0

/** @param {number} now */
function timestampFor(now) {
  const ms = Number.isFinite(now) ? Math.max(0, Math.floor(now)) : Date.now()
  if (ms > lastMs) {
    lastMs = ms
    return ms
  }
  lastMs += 1
  return lastMs
}

export function uuid7(now = Date.now()) {
  const ts = BigInt(timestampFor(now)) & 0xffffffffffffn // 48 bits
  const bytes = new Uint8Array(16)
  let value = ts
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(value & 0xffn)
    value >>= 8n
  }
  const random = globalThis.crypto?.getRandomValues
    ? globalThis.crypto.getRandomValues(new Uint8Array(10))
    : Uint8Array.from(
        { length: 10 },
        () => Math.floor(Math.random() * 256)
      )
  bytes.set(random, 6)
  bytes[6] = (bytes[6] & 0x0f) | 0x70 // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC variant
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// The bridge needs plain random ids too (Infinall conversation labels,
// OpenAI completion ids) where the timestamp ordering does not matter.
export function randomId() {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`
}
