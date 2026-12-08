import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { InfinallAuthPlugin, _internal } from "../index.mjs"
import { infinallAdapter } from "../src/adapters/infinall.mjs"
import { sseLines } from "../src/core/sse.mjs"

const BASE = "https://api.infinall.test/api/v1"

// The live catalogue response shape, as the site's own web client expects
// it: GET /api/v1/chat/api/models returns { models: [...], access,
// council }. The seven entries are verbatim from the site's chat chunk
// (the hardcoded catalogue the picker falls back to); the locked and
// malformed entries prove the parser skips what the site itself would
// not offer.
const liveFixture = JSON.parse(
  readFileSync(new URL("./fixtures/infinall-models-live.json", import.meta.url), "utf8")
)

const SEVEN_IDS = [
  "claude-fable-5-2",
  "claude-opus-5-5",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "claude-sonnet-5-5",
  "FW-GLM-5.3",
  "Kimi-K3.1-Pro"
]

function sseResponse(lines) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(lines.join("\n") + "\n\n"))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  })
}

// An events stream whose lines arrive on a schedule: [delayMs, line].
// The delays are what make a stream "slow" (late first token) or "dead"
// (no line ever arrives).
function delayedSseResponse(schedule) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const [delayMs, line] of schedule) {
        setTimeout(() => {
          try {
            controller.enqueue(encoder.encode(line + "\n"))
          } catch {}
        }, delayMs)
      }
      const last = schedule.length ? Math.max(...schedule.map(([d]) => d)) : 0
      // An empty schedule means a stream that never says anything (not
      // even [DONE]): the idle watchdog, not the server, must end it.
      if (schedule.length) {
        setTimeout(() => {
          try {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
          } catch {}
        }, last + 10)
      }
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  })
}

async function readAll(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  return text
}

// The catalogue prefetch runs fire-and-forget after sign-in; poll the
// provider's model list until the live marker shows up (or time out).
async function waitForLiveModels(hooks, auth, marker, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const models = await hooks.provider.models({}, { auth })
    if (models[marker]) return models
    if (Date.now() > deadline) return models
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe("infinall model auto-detection", () => {
  test("mapModels parses the live catalogue response", () => {
    const models = infinallAdapter.mapModels(liveFixture, infinallAdapter.modelDefaults)

    expect(Object.keys(models).sort()).toEqual([...SEVEN_IDS].sort())
    expect(models["claude-opus-5-5"].name).toBe("Claude Opus 5.5 (Infinall)")
    expect(models["FW-GLM-5.3"].name).toBe("GLM 5.3 (Infinall)")
    expect(models["Kimi-K3.1-Pro"].name).toBe("Kimi K3.1 Pro (Infinall)")
    expect(models["gpt-6.2-astra"].name).toBe("GPT-6.2 Astra (Infinall)")
    // The locked Pro entry is skipped, exactly as the site's picker does.
    expect(models["claude-opus-5-5-pro"]).toBeUndefined()
    // Entries are usable chat models with the lane's limits.
    for (const id of SEVEN_IDS) {
      expect(models[id].limit).toEqual({ context: 200_000, output: 32_000 })
      expect(models[id].tool_call).toBe(true)
      expect(models[id].attachment).toBe(false)
    }
    // Reasoning is advertised for the Claude family only (see the
    // fallbackModels comment: no per-model flag exists in the client).
    expect(models["claude-fable-5-2"].reasoning).toBe(true)
    expect(models["claude-sonnet-5-5"].reasoning).toBe(true)
    expect(models["gpt-6.2-sol"].reasoning).toBe(false)
    expect(models["FW-GLM-5.3"].reasoning).toBe(false)
  })

  test("mapModels accepts a bare array and degrades to {} on garbage", () => {
    const fromArray = infinallAdapter.mapModels(liveFixture.models, infinallAdapter.modelDefaults)
    expect(Object.keys(fromArray).sort()).toEqual([...SEVEN_IDS].sort())

    expect(infinallAdapter.mapModels(null, infinallAdapter.modelDefaults)).toEqual({})
    expect(infinallAdapter.mapModels({}, infinallAdapter.modelDefaults)).toEqual({})
    expect(infinallAdapter.mapModels({ models: "nope" }, infinallAdapter.modelDefaults)).toEqual({})
    expect(infinallAdapter.mapModels({ models: [] }, infinallAdapter.modelDefaults)).toEqual({})
    expect(
      infinallAdapter.mapModels({ models: [{}, { id: "  " }, null] }, infinallAdapter.modelDefaults)
    ).toEqual({})
  })

  test("fallbackModels lists all seven models the site shows", () => {
    const fallback = infinallAdapter.fallbackModels
    expect(Object.keys(fallback).sort()).toEqual([...SEVEN_IDS].sort())
    expect(fallback["claude-fable-5-2"].name).toBe("Claude Fable 5.2 (Infinall)")
    expect(fallback["claude-opus-5-5"].name).toBe("Claude Opus 5.5 (Infinall)")
    expect(fallback["gpt-6.2-astra"].name).toBe("GPT-6.2 Astra (Infinall)")
    expect(fallback["gpt-6.2-sol"].name).toBe("GPT-6.2 Sol (Infinall)")
    expect(fallback["claude-sonnet-5-5"].name).toBe("Claude Sonnet 5.5 (Infinall)")
    expect(fallback["FW-GLM-5.3"].name).toBe("GLM 5.3 (Infinall)")
    expect(fallback["Kimi-K3.1-Pro"].name).toBe("Kimi K3.1 Pro (Infinall)")
  })

  test("defaults point at the live catalogue and wait longer", () => {
    expect(infinallAdapter.defaults.modelsPath).toBe("/chat/api/models")
    expect(infinallAdapter.defaults.timeoutMs).toBe(600_000)
    expect(infinallAdapter.defaults.idleTimeoutMs).toBe(120_000)
  })

  test("session() is the access token and headers() bears it", async () => {
    // headers() is pure: the catalogue prefetch authenticates with it.
    expect(
      infinallAdapter.headers({ userAgent: "ua-test" }, "acc_test_1", { accept: "application/json" })
    ).toEqual({
      "user-agent": "ua-test",
      authorization: "Bearer acc_test_1",
      accept: "application/json"
    })
  })

  test("live catalogue replaces the fallback after sign-in", async () => {
    const original = globalThis.fetch
    const seen = []

    // The live response carries one extra marker model so the test can
    // prove the list came from the endpoint, not from the fallback.
    const livePayload = {
      ...liveFixture,
      models: [
        ...liveFixture.models,
        { id: "live-marker-1", name: "Live Marker", provider: "Test", tag: "marker" }
      ]
    }

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      seen.push({ path: url.pathname, init })
      if (url.pathname.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ data: { accessToken: "acc_live_1" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (url.pathname.endsWith("/chat/api/models")) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer acc_live_1")
        return new Response(JSON.stringify(livePayload), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
    }

    try {
      const auth = { type: "api", key: "rt_live_123456" }
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
      await hooks.auth.loader(async () => auth)

      const models = await waitForLiveModels(hooks, auth, "live-marker-1")
      expect(models["live-marker-1"]).toBeDefined()
      expect(models["live-marker-1"].name).toBe("Live Marker (Infinall)")
      for (const id of SEVEN_IDS) expect(models[id]).toBeDefined()
      expect(seen.some((c) => c.path.endsWith("/chat/api/models"))).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })

  test("a failed catalogue fetch keeps the seven-model fallback", async () => {
    const original = globalThis.fetch

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ data: { accessToken: "acc_live_1" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (url.pathname.endsWith("/chat/api/models")) {
        return new Response("no catalogue here", { status: 404 })
      }
      throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
    }

    try {
      const auth = { type: "api", key: "rt_live_123456" }
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
      await hooks.auth.loader(async () => auth)

      // Give the fire-and-forget prefetch a moment to fail, then ask.
      await new Promise((resolve) => setTimeout(resolve, 200))
      const models = await hooks.provider.models({}, { auth })
      expect(Object.keys(models).sort()).toEqual([...SEVEN_IDS].sort())
    } finally {
      globalThis.fetch = original
    }
  })
})

describe("infinall slow-model waiting", () => {
  test("a slow-but-alive stream is never killed by the idle watchdog", async () => {
    // A chunk every 10ms for ~150ms with a 100ms idle window: the stream
    // stays alive long past a single window because every chunk resets
    // the clock. (Production windows are 120s; the mechanism is the
    // same, only the numbers are smaller here so the test runs fast.)
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        let n = 0
        const tick = () => {
          n += 1
          controller.enqueue(encoder.encode(`data: "chunk${n}"\n\n`))
          if (n < 15) setTimeout(tick, 10)
          else controller.close()
        }
        setTimeout(tick, 10)
      }
    })
    const lines = []
    for await (const line of sseLines(stream, { idleTimeoutMs: 100 })) lines.push(line)
    // Each enqueue is one data line plus the blank line that ends the
    // SSE frame; the data lines are the 15 chunks.
    expect(lines.filter((line) => line.includes("chunk"))).toHaveLength(15)
  })

  test("a dead stream still fails on the idle window", async () => {
    const stream = new ReadableStream({ start() {} })
    await expect(
      (async () => {
        for await (const _line of sseLines(stream, { idleTimeoutMs: 50 })) {
          // unreachable: nothing ever arrives
        }
      })()
    ).rejects.toThrow("Stream idle timeout after 50 ms")
  })

  test("a late first token inside the window succeeds; outside it fails", async () => {
    const encoder = new TextEncoder()
    const mkStream = (firstDelayMs) =>
      new ReadableStream({
        start(controller) {
          setTimeout(() => {
            try {
              controller.enqueue(encoder.encode('data: "late"\n\n'))
              controller.enqueue(encoder.encode("data: [DONE]\n\n"))
              controller.close()
            } catch {
              // The idle watchdog may already have cancelled the reader
              // (that is the point of the out-of-window case); a late
              // enqueue into a closed controller is not an error here.
            }
          }, firstDelayMs)
        }
      })

    const inWindow = []
    for await (const line of sseLines(mkStream(20), { idleTimeoutMs: 100 })) inWindow.push(line)
    expect(inWindow.join("")).toContain("late")

    await expect(
      (async () => {
        for await (const _line of sseLines(mkStream(150), { idleTimeoutMs: 50 })) {
          // unreachable
        }
      })()
    ).rejects.toThrow("Stream idle timeout after 50 ms")
  })

  test("chat waits for a slow first token when idleTimeoutMs allows it", async () => {
    const original = globalThis.fetch

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ data: { accessToken: "acc_slow_1" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (url.pathname.endsWith("/chat/api/chat")) {
        return new Response(JSON.stringify({ run_id: "run_slow" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (url.pathname.endsWith("/chat/api/runs/run_slow/events")) {
        // First token after 60ms, then the rest — inside a 200ms window.
        return delayedSseResponse([
          [60, 'data: "Hello slow model"'],
          [80, 'data: {"type":"model","model":"claude-fable-5-2"}']
        ])
      }
      throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
    }

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE, idleTimeoutMs: 200 })
      const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_slow_123456" }))
      const chatRes = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-fable-5-2",
          messages: [{ role: "user", content: "answer slowly" }]
        })
      })
      expect(chatRes.status).toBe(200)
      const joined = await readAll(chatRes)
      expect(joined).toContain("Hello slow model")
      expect(joined).toContain("claude-fable-5-2")
      expect(joined).toContain('"finish_reason":"stop"')
    } finally {
      globalThis.fetch = original
    }
  })

  test("chat refreshes once and retries when the stream stays dead past the window", async () => {
    const original = globalThis.fetch
    const chatPosts = []

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ data: { accessToken: "acc_dead_1" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (url.pathname.endsWith("/chat/api/chat")) {
        const form = init.body
        chatPosts.push({
          conversationId: form.get("conversation_id"),
          message: form.get("message"),
          history: form.get("history"),
          model: form.get("model")
        })
        return new Response(JSON.stringify({ run_id: "run_dead" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (url.pathname.endsWith("/chat/api/runs/run_dead/events")) {
        // Nothing ever arrives: the idle watchdog must end the turn.
        return delayedSseResponse([])
      }
      throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
    }

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE, idleTimeoutMs: 100 })
      const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_dead_123456" }))
      const chatRes = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-fable-5-2",
          messages: [{ role: "user", content: "answer, if you can" }]
        })
      })
      // v2.8.0: a stuck turn refreshes the SAME conversation once and
      // retries it exactly once; when the retry also stays dead, the lane
      // fails closed with a precise 502 — never a new chat, never a loop.
      expect(chatRes.status).toBe(502)
      const data = await chatRes.json()
      expect(data.error.message).toContain("produced no answer")
      expect(data.error.message).toContain("idle-timeout")
      expect(data.error.message).toContain("one conversation refresh and retry")
      expect(data.error.message).toContain("no new chat was opened")
      // Exactly one refresh retry: two chat POSTs, no more.
      expect(chatPosts).toHaveLength(2)
      // The refresh preserves the conversation AND its memory: same
      // conversation id, same message, same history, same model on both
      // attempts — a refresh that wiped the memory would be as bad as a
      // new chat.
      expect(chatPosts[1].conversationId).toBe(chatPosts[0].conversationId)
      expect(chatPosts[1].message).toBe(chatPosts[0].message)
      expect(chatPosts[1].history).toBe(chatPosts[0].history)
      expect(chatPosts[1].model).toBe(chatPosts[0].model)
    } finally {
      globalThis.fetch = original
    }
  })
})
