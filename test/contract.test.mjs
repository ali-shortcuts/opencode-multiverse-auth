// test/contract.test.mjs
//
// Protocol drift fixtures: sanitised snapshots of what each lane's upstream
// actually returns, one per contract. If the site changes a shape, the
// fixture test that names the contract fails first and says which one —
// instead of the plugin silently producing empty replies.
//
// These fixtures prove the *parser* still understands the shape. They do
// NOT prove live upstream compatibility: no fixture test touches the real
// site, and "last verified" is only ever updated by a maintainer run
// against the live service.

import { describe, expect, test, afterAll, beforeAll } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { createServer } from "node:http"
import { parseArenaLine, parseInfinallEvent, sseLines } from "../src/core/sse.mjs"
import { createTransport } from "../src/core/http.mjs"
import { classify, asRateLimit } from "../src/core/quota.mjs"
import { arenaAdapter } from "../src/adapters/arena.mjs"

const root = new URL("fixtures/", import.meta.url)
const load = (name) => readFileSync(new URL(name, root), "utf8")
const loadJson = (name) => JSON.parse(load(name))

const encoder = new TextEncoder()
function streamOf(chunks) {
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(chunks[i++])
      else c.close()
    }
  })
}
async function linesOf(text) {
  const out = []
  for await (const line of sseLines(streamOf([encoder.encode(text)]))) out.push(line)
  return out
}

describe("contract fixtures are sanitised", () => {
  test("no fixture contains a real-looking secret", () => {
    const files = readdirSync(root).filter((f) => !f.startsWith("."))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const text = load(file)
      // A real JWT (three base64 segments), a real base64 session, or a
      // real cookie value would mean a live credential leaked into a
      // fixture. The fixtures use "fake-…" placeholders only.
      expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./)
      expect(text).not.toMatch(/base64-[A-Za-z0-9+/=_-]{20,}/)
      expect(text).not.toContain("refresh_token=eyJ")
      expect(text).not.toContain("arena-auth-prod-v1=")
    }
  })
})

describe("arena contracts", () => {
  test("arena/auth-success: a successful sign-in carries a user, no session in the body", () => {
    const body = loadJson("arena-auth-success.json")
    expect(body.contract).toBe("arena/auth-success")
    expect(body.success).toBe(true)
    expect(body.user.emailConfirmed).toBe(true)
    expect(body).not.toHaveProperty("access_token")
  })

  test("arena/auth-failure: a failed sign-in carries an error, never a session", () => {
    const body = loadJson("arena-auth-failure.json")
    expect(body.contract).toBe("arena/auth-failure")
    expect(body.success).toBe(false)
    expect(typeof body.error).toBe("string")
  })

  test("arena/refresh-grant: a Supabase grant rotates the refresh token", () => {
    const body = loadJson("arena-refresh.json")
    expect(body.contract).toBe("arena/refresh-grant")
    expect(body.access_token).toBeTruthy()
    expect(body.refresh_token).toBeTruthy()
    expect(body.expires_in).toBeGreaterThan(0)
  })

  test("arena/model-catalogue: the chat-rank sentinel and userSelectable filter the list", () => {
    const body = loadJson("arena-catalogue.json")
    const models = arenaAdapter.mapModels(body, arenaAdapter.modelDefaults)
    // The image specialist (chat rank past the sentinel) is excluded.
    expect(models["66666666-7777-8888-9999-000000000000"]).toBeUndefined()
    // The hidden model (userSelectable false) is excluded.
    expect(models["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]).toBeUndefined()
    // The chat model survives, with its public name as an alias.
    expect(models["11111111-2222-3333-4444-555555555555"]).toBeDefined()
    expect(models["11111111-2222-3333-4444-555555555555"].alias).toBe("fake-model-high")
  })

  test("arena/stream-valid: text, reasoning, citations and finish parse in order", async () => {
    const lines = await linesOf(load("arena-stream-valid.txt"))
    const kinds = lines.map((l) => parseArenaLine(l).kind)
    expect(kinds).toEqual(["text", "text", "reasoning", "citations", "finish"])
    expect(parseArenaLine(lines[0]).text).toBe("Hello")
    expect(parseArenaLine(lines[3]).citations).toHaveLength(1)
    expect(parseArenaLine(lines[4]).finish).toBe("stop")
  })

  test("arena/stream-error: an a3 line is an error, not text", async () => {
    const lines = await linesOf(load("arena-stream-error.txt"))
    const events = lines.map((l) => parseArenaLine(l))
    expect(events[0]).toEqual({ kind: "text", text: "Hello" })
    expect(events[1].kind).toBe("error")
    expect(events[1].message).toContain("overloaded")
  })
})

describe("infinall contracts", () => {
  test("infinall/refresh: a refresh returns a rotated refresh token", () => {
    const body = loadJson("infinall-refresh.json")
    expect(body.contract).toBe("infinall/refresh")
    expect(body.access_token).toBeTruthy()
    expect(body.refresh_token).toBeTruthy()
    expect(body.refresh_token).not.toBe("fake-access-token")
  })

  test("infinall/chat-start: a chat start carries a run_id", () => {
    const body = loadJson("infinall-chat-start.json")
    expect(body.contract).toBe("infinall/chat-start")
    expect(typeof body.run_id).toBe("string")
    expect(body.run_id.length).toBeGreaterThan(0)
  })

  test("infinall/stream-valid: model, text, context and [DONE] parse in order", async () => {
    const lines = await linesOf(load("infinall-stream-valid.txt"))
    const events = lines.map((l) => parseInfinallEvent(l.replace(/^data:\s?/, "")))
    expect(events.map((e) => e.kind)).toEqual(["model", "text", "text", "context", "done"])
    expect(events[0].model).toBe("claude-opus-5-5")
    expect(events[3].context).toBe(1234)
  })

  test("infinall/stream-error: an error event ends the turn with a message", async () => {
    const lines = await linesOf(load("infinall-stream-error.txt"))
    const events = lines.map((l) => parseInfinallEvent(l.replace(/^data:\s?/, "")))
    expect(events[0].kind).toBe("text")
    expect(events[1]).toEqual({ kind: "error", message: "run failed" })
  })
})

describe("cross-lane contracts", () => {
  test("upstream-error-inside-200: a refusal in a 200 body becomes a 429", () => {
    const body = loadJson("upstream-error-200.json")
    const hit = classify(body.error.message)
    expect(hit.denial).toBe(true)
    expect(hit.kind).toBe("limit")
    const limit = asRateLimit(hit, { label: "Arena" })
    expect(limit.status).toBe(429)
    expect(limit.body.error.code).toBe("quota_exhausted")
    expect(limit.retryAfter).toBeGreaterThan(0)
  })

  test("truncated-stream: a stream cut mid-line ends cleanly, the partial line is ignored", async () => {
    const lines = await linesOf(load("truncated-stream.txt"))
    expect(lines).toEqual(['a0:"Hello"', 'a0:"partial'])
    expect(parseArenaLine(lines[0]).kind).toBe("text")
    // The partial line is not valid JSON, so it is ignored, never text.
    expect(parseArenaLine(lines[1]).kind).toBe("ignore")
  })
})

describe("contract: an HTML page is never treated as an API reply", () => {
  let server, port
  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(load("arena-html-challenge.txt"))
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = server.address().port
  })
  afterAll(() => server.close())

  test("arena/html-challenge: the transport rejects a web page with the real reason", async () => {
    const transport = createTransport({
      token: "fake-token",
      baseURL: `http://127.0.0.1:${port}`,
      meta: { label: "test", authScheme: "bearer", userAgent: "test/1", clientTag: "test" },
      timeoutMs: 5000,
      mode: "meta",
      networkRetries: 0,
      log: { debug: () => {} }
    })
    await expect(
      transport(`http://127.0.0.1:${port}/nextjs-api/model-catalog`, { method: "GET" })
    ).rejects.toThrow("answered with a web page")
  })
})
