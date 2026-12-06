// test/redact.test.mjs
//
// Doc requirement #18: "no token, cookie or email in a log line".
//
// Redaction is the kind of code that looks obviously right and leaks one shape
// nobody thought of. The Arena session cookie was exactly that: it carries a
// full browser session and had no rule, so it went to the log verbatim.

import { describe, expect, test } from "bun:test"
import { redact } from "../src/core/log.mjs"

const SECRETS = {
  "infinall pasted key": "inf_AbCdEf123456",
  "bearer token": "Bearer abcdef1234567890",
  "jwt access token": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl",
  "base64 session": "base64-eyJhYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5",
  "refresh cookie pair": "refresh_token=abcdef123456",
  "arena session cookie": "arena-auth-prod-v1=YWJjZGVmZ2hpamtsbW5vcA",
  "arena chunked cookie": "arena-auth-prod-v1.0=chunkvalue123456",
  "generic session pair": "session=abcdefghijklmnop",
  "openai-style key": "sk-abcdefgh12345678",
  "arena key": "arena_AbCdEf12345",
  "email:password paste": "you@example.com:SecretPass123456",
  "url with userinfo": "https://user:SecretPass123456@arena.ai/chat"
}

describe("redaction: every secret shape", () => {
  for (const [name, secret] of Object.entries(SECRETS)) {
    test(`${name} is redacted`, () => {
      const out = redact(`log line with ${secret} in it`)
      expect(out).not.toContain(secret)
      expect(out).toContain("redacted")
    })
  }

  test("a secret surrounded by other text is still caught", () => {
    const out = redact('Cookie: arena-auth-prod-v1=SECRETVALUE; Path=/; HttpOnly')
    expect(out).not.toContain("SECRETVALUE")
    expect(out).toContain("Path=/")
  })

  test("an email:password pair is fully redacted, email included", () => {
    const out = redact("sign-in failed for you@example.com:SecretPass123456")
    expect(out).not.toContain("you@example.com")
    expect(out).not.toContain("SecretPass123456")
    expect(out).toContain("redacted")
  })

  test("a URL keeps its host but loses its userinfo", () => {
    const out = redact("fetch failed for https://user:SecretPass123456@arena.ai/chat")
    expect(out).not.toContain("user:SecretPass123456")
    expect(out).toContain("arena.ai/chat")
  })

  test("a bare host:port is not mistaken for a credential", () => {
    const line = "listening on http://127.0.0.1:8790/__health"
    expect(redact(line)).toBe(line)
  })

  test("two secrets on one line are both caught", () => {
    const out = redact("a Bearer aaaaaaaabbbbbbbb b arena-auth-prod-v1=zzzzzzzzzzzz")
    expect(out).not.toContain("aaaaaaaabbbbbbbb")
    expect(out).not.toContain("zzzzzzzzzzzz")
  })
})

describe("redaction: it does not destroy the line", () => {
  test("ordinary text passes through unchanged", () => {
    const line = "HTTP 429 from /chat/api/chat after 1200ms"
    expect(redact(line)).toBe(line)
  })

  test("the shape of the line survives, so a bug is still diagnosable", () => {
    const out = redact("refresh_token=abcdef123456 failed with 401")
    expect(out).toContain("refresh_token=")
    expect(out).toContain("401")
  })

  test("non-strings are returned as-is rather than stringified", () => {
    expect(redact(undefined)).toBe(undefined)
    expect(redact(42)).toBe(42)
    expect(redact(null)).toBe(null)
  })

  test("an empty string is fine", () => {
    expect(redact("")).toBe("")
  })
})

describe("redaction: no leak through logging", () => {
  test("a logger call with a secret in it does not print the secret", () => {
    const lines = []
    const original = console.error
    console.error = (...args) => lines.push(args.join(" "))
    return import("../src/core/log.mjs").then(({ makeLogger }) => {
      try {
        const log = makeLogger("test", true)
        log.warn("token was", "arena-auth-prod-v1=SUPERSECRETVALUE")
        log.error("failed", { cookie: "refresh_token=SECRET123456" })
      } finally {
        console.error = original
      }
      const joined = lines.join("\n")
      expect(joined).not.toContain("SUPERSECRETVALUE")
      expect(joined).toContain("redacted")
    })
  })
})

describe("redaction: objects and line integrity", () => {
  const capture = async (fn) => {
    const { makeLogger } = await import("../src/core/log.mjs")
    const lines = []
    const original = console.error
    console.error = (...a) => lines.push(a.join(" "))
    try {
      fn(makeLogger("t", true))
    } finally {
      console.error = original
    }
    return lines.join("\n")
  }

  test("a secret inside a logged object is redacted", async () => {
    // JSON.stringify used to run after redact(), so an object's fields went
    // to the log intact.
    const out = await capture((log) => log.error("ctx", { cookie: "arena-auth-prod-v1=SLIPPEDTHROUGH" }))
    expect(out).not.toContain("SLIPPEDTHROUGH")
    expect(out).toContain("redacted")
  })

  test("two secrets in one object are both caught", async () => {
    const out = await capture((log) =>
      log.error("ctx", { a: "arena-auth-prod-v1=AAAABBBB", b: "Bearer CCCCDDDD" })
    )
    expect(out).not.toContain("AAAABBBB")
    expect(out).not.toContain("CCCCDDDD")
  })

  test("redacting a JSON line leaves it parseable", async () => {
    // The cookie rule used to eat the closing quote of a JSON string.
    const out = await capture((log) => log.error("x", { cookie: "arena-auth-prod-v1=SECRET" }))
    const json = out.slice(out.indexOf("{"))
    expect(() => JSON.parse(json)).not.toThrow()
  })

  test("a circular object does not throw from the logger", async () => {
    const circular = { a: 1 }
    circular.self = circular
    const out = await capture((log) => log.error("x", circular))
    expect(out).toContain("unserialisable")
  })
})
