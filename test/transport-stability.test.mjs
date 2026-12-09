import { describe, expect, test } from "bun:test"
import { createTransport } from "../src/core/http.mjs"
import { createCache, createBreaker } from "../src/core/cache.mjs"

const meta = { label: "test", authScheme: "bearer", userAgent: "test/1", clientTag: "test" }

function patchFetch(fn) {
  const original = globalThis.fetch
  globalThis.fetch = fn
  return () => { globalThis.fetch = original }
}

describe("stability: bounded cache", () => {
  test("evicts the least recently used entry when full", async () => {
    const cache = createCache({ maxEntries: 2 })
    await cache.resolve("a", 60_000, async () => "A")
    await cache.resolve("b", 60_000, async () => "B")
    await cache.resolve("a", 60_000, async () => "A2")
    await cache.resolve("c", 60_000, async () => "C")

    let calls = 0
    expect(await cache.resolve("a", 60_000, async () => { calls += 1; return "new-a" })).toBe("A")
    expect(await cache.resolve("b", 60_000, async () => { calls += 1; return "new-b" })).toBe("new-b")
    expect(calls).toBe(1)
  })

  test("expires entries before serving them", async () => {
    let now = 100
    const cache = createCache({ clock: () => now })
    await cache.resolve("k", 10, async () => "old")
    now = 111
    expect(await cache.resolve("k", 10, async () => "fresh")).toBe("fresh")
  })
})

describe("stability: circuit breaker half-open probe", () => {
  test("allows one probe after cooldown and blocks concurrent probes", () => {
    let now = 0
    const breaker = createBreaker({ threshold: 2, coolDownMs: 100, clock: () => now })
    breaker.recordFailure("provider")
    breaker.recordFailure("provider")
    expect(breaker.isOpen("provider")).toBe(true)
    now = 101
    expect(breaker.isOpen("provider")).toBe(false)
    expect(breaker.isOpen("provider")).toBe(true)
    breaker.recordSuccess("provider")
    expect(breaker.isOpen("provider")).toBe(false)
  })

  test("a failed half-open probe reopens the breaker", () => {
    let now = 0
    const breaker = createBreaker({ threshold: 1, coolDownMs: 100, clock: () => now })
    breaker.recordFailure("provider")
    now = 101
    expect(breaker.isOpen("provider")).toBe(false)
    breaker.recordFailure("provider")
    expect(breaker.isOpen("provider")).toBe(true)
  })
})

describe("stability: transport network retries", () => {
  test("retries a lowercase GET after a transient network failure", async () => {
    let calls = 0
    const restore = patchFetch(async () => {
      calls += 1
      if (calls === 1) throw new Error("fetch failed: ECONNRESET")
      return Response.json({ ok: true })
    })
    try {
      const transport = createTransport({ token: "token", baseURL: "https://api.test", meta, timeoutMs: 1000, mode: "meta", networkRetries: 1, networkRetryBaseMs: 1 })
      const response = await transport("https://api.test/models", { method: "get" })
      expect(response.status).toBe(200)
      expect(calls).toBe(2)
    } finally { restore() }
  })

  test("does not retry a POST with a body after a network failure", async () => {
    let calls = 0
    const restore = patchFetch(async () => {
      calls += 1
      throw new Error("fetch failed: ECONNRESET")
    })
    try {
      const transport = createTransport({ token: "token", baseURL: "https://api.test", meta, timeoutMs: 1000, mode: "chat", networkRetries: 3, networkRetryBaseMs: 1 })
      await expect(transport("https://api.test/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow("ECONNRESET")
      expect(calls).toBe(1)
    } finally { restore() }
  })

  test("cancelling during backoff stops further attempts", async () => {
    let calls = 0
    const controller = new AbortController()
    const restore = patchFetch(async () => {
      calls += 1
      throw new Error("fetch failed: ECONNRESET")
    })
    try {
      const transport = createTransport({ token: "token", baseURL: "https://api.test", meta, timeoutMs: 1000, mode: "meta", networkRetries: 3, networkRetryBaseMs: 100 })
      const pending = transport("https://api.test/models", { method: "GET", signal: controller.signal })
      setTimeout(() => controller.abort(), 5)
      await expect(pending).rejects.toThrow()
      expect(calls).toBe(1)
    } finally { restore() }
  })

  test("converts a stalled request into a timeout", async () => {
    const restore = patchFetch((_input, init = {}) => new Promise((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true })
    }))
    try {
      const transport = createTransport({ token: "token", baseURL: "https://api.test", meta, timeoutMs: 10, mode: "meta", networkRetries: 0 })
      await expect(transport("https://api.test/models", { method: "GET" })).rejects.toMatchObject({ name: "TimeoutError" })
    } finally { restore() }
  })
})
