// test/diagnostics.test.mjs
//
// The diagnostics sink is opt-in and disabled by default, and it only ever
// sees allowlisted fields. These tests prove both halves: that nothing is
// recorded until a host opts in, and that a hostile or careless caller
// cannot smuggle a prompt, an answer, a credential or a path into an event.

import { describe, expect, test, afterAll, beforeAll } from "bun:test"
import { createServer } from "node:http"
import { createDiagnostics, statusClassOf, DIAGNOSTIC_FIELDS } from "../src/core/diagnostics.mjs"
import { defineProvider } from "../src/registry.mjs"
import { templateAdapter } from "../src/adapters/_template.mjs"

const CANARY = "canary-secret-0123456789abcdef"

describe("diagnostics: the sink is off until a host opts in", () => {
  test("a fresh sink records nothing", () => {
    const d = createDiagnostics()
    expect(d.enabled).toBe(false)
    expect(d.record({ provider: "x", operation: "chat" })).toBeNull()
    expect(d.snapshot()).toEqual([])
  })

  test("enable() starts recording; disable() stops it", () => {
    const d = createDiagnostics()
    d.enable()
    expect(d.record({ provider: "x", operation: "chat" })).not.toBeNull()
    expect(d.snapshot()).toHaveLength(1)
    d.disable()
    expect(d.record({ provider: "x", operation: "chat" })).toBeNull()
    expect(d.snapshot()).toHaveLength(1)
  })

  test("an event without provider or operation is dropped", () => {
    const d = createDiagnostics({ enabled: true })
    expect(d.record({})).toBeNull()
    expect(d.record({ provider: "x" })).toBeNull()
    expect(d.record({ operation: "chat" })).toBeNull()
    expect(d.snapshot()).toEqual([])
  })
})

describe("diagnostics: the allowlist is the whole schema", () => {
  test("only the allowlisted fields survive", () => {
    const d = createDiagnostics({ enabled: true })
    const event = d.record({
      provider: "infinall",
      operation: "chat",
      statusClass: "2xx",
      durationMs: 123.6,
      retryCount: 1,
      cacheHit: true,
      breakerState: "closed",
      streamCompletion: "complete",
      contract: "infinall/chat-start"
    })
    expect(Object.keys(event).sort()).toEqual([...DIAGNOSTIC_FIELDS, "at"].sort())
    expect(event.durationMs).toBe(124)
    expect(event.contract).toBe("infinall/chat-start")
  })

  test("a prompt, an answer, tool arguments and credentials are dropped", () => {
    const d = createDiagnostics({ enabled: true })
    const event = d.record({
      provider: "infinall",
      operation: "chat",
      prompt: `write a poem about ${CANARY}`,
      output: `the secret is ${CANARY}`,
      toolArgs: { path: "/etc/passwd" },
      token: CANARY,
      cookie: `arena-auth-prod-v1=${CANARY}`,
      email: "someone@example.com",
      query: `?token=${CANARY}`,
      path: "/home/someone/secret",
      request: { headers: { authorization: `Bearer ${CANARY}` } }
    })
    expect(JSON.stringify(event)).not.toContain(CANARY)
    expect(JSON.stringify(event)).not.toContain("someone@example.com")
    expect(JSON.stringify(event)).not.toContain("/home/someone")
    expect(JSON.stringify(event)).not.toContain("poem")
    expect(Object.keys(event).sort()).toEqual(["at", "operation", "provider", "requestId"].sort())
  })

  test("invalid values are dropped, not coerced", () => {
    const d = createDiagnostics({ enabled: true })
    const event = d.record({
      provider: "infinall",
      operation: "chat",
      statusClass: "banana",
      durationMs: -5,
      retryCount: "two",
      cacheHit: "yes",
      breakerState: "half-open",
      streamCompletion: "still-going"
    })
    expect(event.statusClass).toBeUndefined()
    expect(event.durationMs).toBeUndefined()
    expect(event.retryCount).toBeUndefined()
    expect(event.cacheHit).toBeUndefined()
    expect(event.breakerState).toBeUndefined()
    expect(event.streamCompletion).toBeUndefined()
  })

  test("a requestId is generated when the caller does not supply one", () => {
    const d = createDiagnostics({ enabled: true })
    const a = d.record({ provider: "x", operation: "chat" })
    const b = d.record({ provider: "x", operation: "chat" })
    expect(a.requestId).toBeTruthy()
    expect(b.requestId).toBeTruthy()
    expect(a.requestId).not.toBe(b.requestId)
  })

  test("the buffer caps itself", () => {
    const d = createDiagnostics({ enabled: true, maxEvents: 3 })
    for (let i = 0; i < 5; i++) d.record({ provider: "x", operation: `op${i}` })
    const snap = d.snapshot()
    expect(snap).toHaveLength(3)
    expect(snap.map((e) => e.operation)).toEqual(["op2", "op3", "op4"])
  })

  test("a failing listener never breaks recording", () => {
    const d = createDiagnostics({ enabled: true })
    const seen = []
    d.on(() => {
      throw new Error("listener blew up")
    })
    d.on((e) => seen.push(e))
    const event = d.record({ provider: "x", operation: "chat" })
    expect(event).not.toBeNull()
    expect(seen).toHaveLength(1)
  })

  test("snapshot() returns copies, not the live buffer", () => {
    const d = createDiagnostics({ enabled: true })
    d.record({ provider: "x", operation: "chat" })
    const snap = d.snapshot()
    snap[0].operation = "tampered"
    expect(d.snapshot()[0].operation).toBe("chat")
  })
})

describe("diagnostics: statusClassOf", () => {
  test("statuses map to their class", () => {
    expect(statusClassOf(200)).toBe("2xx")
    expect(statusClassOf(204)).toBe("2xx")
    expect(statusClassOf(302)).toBe("3xx")
    expect(statusClassOf(401)).toBe("4xx")
    expect(statusClassOf(429)).toBe("4xx")
    expect(statusClassOf(502)).toBe("5xx")
    expect(statusClassOf("502")).toBe("error")
    expect(statusClassOf(undefined)).toBe("error")
  })
})

describe("diagnostics: wired into the registry metadata path", () => {
  let server, port
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/models") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ data: [{ id: "template-default", object: "model" }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = server.address().port
  })
  afterAll(() => server.close())

  test("a models call records a 2xx event with a cache miss, then a cache hit", async () => {
    const plugin = await defineProvider(templateAdapter)({}, {
      apiBase: `http://127.0.0.1:${port}`,
      vault: false,
      diagnostics: true
    })
    expect(plugin.diagnostics).not.toBeNull()
    const auth = { type: "api", key: "fake-key" }
    const first = await plugin.provider.models({ models: templateAdapter.fallbackModels }, { auth })
    expect(Object.keys(first)).toContain("template-default")
    const second = await plugin.provider.models({ models: templateAdapter.fallbackModels }, { auth })
    expect(Object.keys(second)).toContain("template-default")

    const events = plugin.diagnostics.snapshot()
    expect(events.length).toBe(2)
    for (const e of events) {
      expect(e.provider).toBe("template")
      expect(e.operation).toBe("models")
      expect(e.statusClass).toBe("2xx")
      expect(typeof e.durationMs).toBe("number")
      expect(e.breakerState).toBe("closed")
      expect(JSON.stringify(e)).not.toContain("fake-key")
    }
    expect(events[0].cacheHit).toBe(false)
    expect(events[1].cacheHit).toBe(true)
  })

  test("diagnostics stay off unless the host opts in", async () => {
    const plugin = await defineProvider(templateAdapter)({}, {
      apiBase: `http://127.0.0.1:${port}`,
      vault: false
    })
    expect(plugin.diagnostics).toBeNull()
  })
})
