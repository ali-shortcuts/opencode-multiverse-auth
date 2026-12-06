// test/safe-errors.test.mjs
//
// Outward-facing errors must never carry a credential. The canaries below
// are fake secrets in every shape the lanes handle; each one is pushed
// through every error boundary (safeErrorMessage, readError, the SSE error
// response, the logger) and the test fails if the full canary value shows
// up anywhere a client, a log reader or a bug report could see it.

import { describe, expect, test } from "bun:test"
import { safeErrorMessage, safeError, readError } from "../src/core/errors.mjs"
import { sseErrorResponse } from "../src/core/sse.mjs"
import { makeLogger } from "../src/core/log.mjs"

// Fake secrets, shaped exactly like the real ones. None of these is a real
// credential; they exist only so a leak is detectable by string search.
const CANARIES = {
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnktdXNlciIsImV4cCI6OTk5OTk5OTk5OX0.canary-signature-0123456789abcdef",
  base64Session: "base64-canarysessionvalue0123456789abcdefghij",
  arenaCookie: "arena-auth-prod-v1=base64-canarycookievalue0123456789abcdefghij",
  arenaCookieChunk: "arena-auth-prod-v1.0=base64-canarychunkvalue0123456789abcdefghij",
  refreshPair: "refresh_token=canary-refresh-token-0123456789abcdef",
  bearer: "Bearer canary-bearer-token-0123456789abcdef",
  apiKey: "sk-canary-api-key-0123456789abcdef",
  infinallKey: "inf_canary-key-0123456789abcdef",
  urlToken: "https://arena.ai/nextjs-api/stream?token=canary-url-token-0123456789abcdef&model=x",
  urlUserinfo: "https://canary-user:canary-pass-0123456789@arena.ai/chat",
  emailPassword: "you@example.com:canary-password-0123456789"
}

const ALL = Object.values(CANARIES)

function assertNoCanary(text, where) {
  for (const canary of ALL) {
    expect(String(text ?? "")).not.toContain(canary)
  }
}

describe("safe errors: no canary ever leaves the plugin", () => {
  test("safeErrorMessage scrubs every secret shape", () => {
    for (const [name, canary] of Object.entries(CANARIES)) {
      const out = safeErrorMessage(`Upstream said: ${canary}`)
      expect(out).not.toContain(canary)
      expect(out.length).toBeGreaterThan(0)
    }
  })

  test("safeErrorMessage keeps the useful part of the message", () => {
    const out = safeErrorMessage("Arena chat failed (HTTP 429): rate limited")
    expect(out).toContain("429")
    expect(safeError("upstream_error", "boom").code).toBe("upstream_error")
    expect(safeError("upstream_error", "boom").message).toBe("boom")
    expect(safeErrorMessage("")).toBe("Request failed")
    expect(safeErrorMessage(null)).toBe("Request failed")
  })

  test("safeErrorMessage strips credentials from URLs", () => {
    const out = safeErrorMessage(`fetch failed for ${CANARIES.urlToken}`)
    expect(out).not.toContain("canary-url-token-0123456789abcdef")
    expect(out).toContain("token=…redacted")
    const out2 = safeErrorMessage(`fetch failed for ${CANARIES.urlUserinfo}`)
    expect(out2).not.toContain("canary-user")
    expect(out2).not.toContain("canary-pass-0123456789")
    expect(out2).toContain("…redacted@arena.ai")
  })

  test("safeErrorMessage caps a huge upstream body", () => {
    const out = safeErrorMessage("x".repeat(10_000), { maxLength: 300 })
    expect(out.length).toBeLessThanOrEqual(301)
  })

  test("readError never returns a canary from a JSON error body", async () => {
    const body = JSON.stringify({
      error: { message: `bad token ${CANARIES.jwt} rejected` }
    })
    const response = new Response(body, {
      status: 401,
      headers: { "content-type": "application/json" }
    })
    assertNoCanary(await readError(response), "json readError")
  })

  test("readError never returns a canary from a text error body", async () => {
    const response = new Response(
      `session ${CANARIES.arenaCookie} expired; ${CANARIES.refreshPair}`,
      { status: 403, headers: { "content-type": "text/plain" } }
    )
    assertNoCanary(await readError(response), "text readError")
  })

  test("readError never returns a canary from a URL in the body", async () => {
    const response = new Response(`redirect to ${CANARIES.urlToken}`, {
      status: 302,
      headers: { "content-type": "text/plain" }
    })
    assertNoCanary(await readError(response), "url readError")
  })

  test("the SSE error response never carries a canary", () => {
    for (const canary of ALL) {
      const { body } = sseErrorResponse(502, `failed: ${canary}`)
      assertNoCanary(body, "sseErrorResponse")
      const parsed = JSON.parse(body)
      expect(parsed.error.type).toBe("upstream_error")
      expect(parsed.error.code).toBe(502)
    }
  })

  test("the logger never prints a full canary either", () => {
    const lines = []
    const realError = console.error
    console.error = (...parts) => lines.push(parts.join(" "))
    try {
      const log = makeLogger("test", true)
      for (const canary of ALL) log.error(`something failed: ${canary}`)
      log.error({ nested: { token: CANARIES.jwt } })
    } finally {
      console.error = realError
    }
    for (const line of lines) assertNoCanary(line, "log line")
  })
})
