import { describe, expect, test } from "bun:test"
import { _internal } from "../index.mjs"

const {
  normaliseBaseURL,
  sameOrigin,
  signedHeaders,
  retryableStatus,
  retryDelay,
  canRetry,
  extractModels,
  normaliseUsage,
  createCache,
  createBreaker,
  fingerprint,
  redact,
  isAbsent
} = _internal

describe("core: url", () => {
  test("rejects plain http on a remote host", () => {
    expect(() => normaliseBaseURL("http://example.com/v1", "Test")).toThrow()
  })

  test("allows http on loopback and trims trailing slash", () => {
    expect(normaliseBaseURL("http://127.0.0.1:8787/v1/"))
      .toBe("http://127.0.0.1:8787/v1")
  })

  test("strips query and hash", () => {
    expect(normaliseBaseURL("https://api.example.com/v1?k=1#x"))
      .toBe("https://api.example.com/v1")
  })

  test("blocks another origin", () => {
    expect(() => sameOrigin("https://attacker.example/v1/models", "https://api.example.com/v1"))
      .toThrow("unexpected origin")
  })

  test("allows relative request on configured origin", () => {
    const target = sameOrigin("chat/completions", "https://api.example.com/v1")
    expect(target.origin).toBe("https://api.example.com")
  })
})

describe("core: headers", () => {
  const meta = { userAgent: "test/1.0", clientTag: "magpie" }

  test("signs with bearer token", () => {
    const h = signedHeaders({}, "inf_token_123", meta)
    expect(h.get("authorization")).toBe("Bearer inf_token_123")
  })

  test("strips sensitive inbound headers", () => {
    const h = signedHeaders({
      headers: {
        cookie: "session=secret",
        "set-cookie": "secret",
        "proxy-authorization": "Basic x",
        "x-api-key": "foreign"
      }
    }, "inf_token_123", meta)

    expect(h.get("cookie")).toBeNull()
    expect(h.get("set-cookie")).toBeNull()
    expect(h.get("proxy-authorization")).toBeNull()
    expect(h.get("x-api-key")).toBeNull()
  })

  test("supports x-api-key scheme", () => {
    const h = signedHeaders({}, "key_abc", { ...meta, authScheme: "x-api-key" })
    expect(h.get("x-api-key")).toBe("key_abc")
    expect(h.get("authorization")).toBeNull()
  })

  test("adds request id", () => {
    const h = signedHeaders({}, "t_12345678", meta)
    expect(h.get("x-request-id")).toBeTruthy()
  })
})

describe("core: retry and absent status", () => {
  test("identifies retryable HTTP statuses", () => {
    for (const s of [408, 425, 429, 500, 502, 503, 504]) {
      expect(retryableStatus(s)).toBe(true)
    }
    for (const s of [200, 201, 400, 401, 403, 404, 422]) {
      expect(retryableStatus(s)).toBe(false)
    }
  })

  test("treats 404, 405 and 501 as absent", () => {
    expect(isAbsent(404)).toBe(true)
    expect(isAbsent(405)).toBe(true)
    expect(isAbsent(501)).toBe(true)
    expect(isAbsent(500)).toBe(false)
  })

  test("obeys numeric Retry-After", () => {
    const response = { headers: new Headers({ "retry-after": "2" }) }
    expect(retryDelay(response, 0)).toBe(2000)
  })

  test("backs off exponentially", () => {
    const first = retryDelay(undefined, 0)
    const third = retryDelay(undefined, 2)
    expect(third).toBeGreaterThan(first)
  })

  test("does not retry stream bodies", () => {
    expect(canRetry({ body: "text" })).toBe(true)
    expect(canRetry({ body: new ReadableStream() })).toBe(false)
  })
})

describe("core: cache and breaker", () => {
  test("serves repeated readers from cache", async () => {
    const cache = createCache()
    let calls = 0
    const load = async () => {
      calls += 1
      return calls
    }
    await cache.resolve("k", 10_000, load)
    await cache.resolve("k", 10_000, load)
    expect(calls).toBe(1)
  })

  test("single-flights parallel readers", async () => {
    const cache = createCache()
    let calls = 0
    const load = async () => {
      calls += 1
      await new Promise((r) => setTimeout(r, 20))
      return calls
    }

    await Promise.all([
      cache.resolve("k", 10_000, load),
      cache.resolve("k", 10_000, load),
      cache.resolve("k", 10_000, load)
    ])

    expect(calls).toBe(1)
  })

  test("opens breaker after threshold", () => {
    const breaker = createBreaker({ threshold: 3, coolDownMs: 10_000 })
    expect(breaker.isOpen("a")).toBe(false)
    breaker.recordFailure("a")
    breaker.recordFailure("a")
    expect(breaker.isOpen("a")).toBe(false)
    breaker.recordFailure("a")
    expect(breaker.isOpen("a")).toBe(true)
    breaker.recordSuccess("a")
    expect(breaker.isOpen("a")).toBe(false)
  })

  test("fingerprints separate accounts differently", () => {
    expect(fingerprint("token_a")).not.toBe(fingerprint("token_b"))
  })
})

describe("core: normalisation", () => {
  test("normalises OpenAI-style model list", () => {
    const models = extractModels({
      data: [{
        id: "fable-5.2",
        name: "Fable 5.2",
        context_window: 100_000,
        max_output_tokens: 16_000,
        reasoning: true
      }]
    })

    expect(models["fable-5.2"].limit.context).toBe(100_000)
    expect(models["fable-5.2"].reasoning).toBe(true)
  })

  test("reads array and models key", () => {
    expect(Object.keys(extractModels([{ id: "a" }]))).toEqual(["a"])
    expect(Object.keys(extractModels({ models: [{ id: "b" }] }))).toEqual(["b"])
  })

  test("detects vision from modalities", () => {
    const models = extractModels({ data: [{ id: "m", modalities: ["text", "image"] }] })
    expect(models.m.attachment).toBe(true)
  })

  test("calculates usage percentage from used and total", () => {
    const usage = normaliseUsage({ used: 25, total: 100, plan: "Pro" }, "X")
    expect(usage.plan).toBe("Pro")
    expect(usage.windows[0].used).toBe(25)
  })

  test("keeps several usage windows", () => {
    const usage = normaliseUsage({
      plan: "Max",
      windows: [
        { name: "5 hours", percent: 40, span_seconds: 18_000 },
        { name: "7 days", percent: 12 }
      ]
    }, "X")

    expect(usage.windows).toHaveLength(2)
    expect(usage.windows[0].span).toBe(18_000)
  })
})

describe("core: redaction", () => {
  test("redacts bearer tokens", () => {
    const line = redact("failed with Bearer inf_live_abcdefghijkl")
    expect(line).not.toContain("abcdefghijkl")
  })

  test("redacts arena-like tokens", () => {
    const line = redact("arena_abcdefghijkl")
    expect(line).not.toContain("abcdefghijkl")
  })
})
