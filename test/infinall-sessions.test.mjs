// test/infinall-sessions.test.mjs

// Test the wire ID, caller transcript, and bounded retry independently.
// Each fake account has the same shape as a registry account context.

import { describe, expect, test } from "bun:test"
import { InfinallAuthPlugin } from "../index.mjs"
import {
  infinallAdapter,
  infinallConversationId,
  getInfinallConversation,
  infinallConversationSnapshot,
  InfinallNoAnswerError
} from "../src/adapters/infinall.mjs"

const BASE = "https://api.infinall.test/api/v1"
const SESSION = "fixture-session"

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

// A stream that never enqueues and never closes: only the idle watchdog
// can end a turn that reads it.
function hangingSseResponse() {
  return new Response(new ReadableStream({}), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  })
}

// A stream that emits one line immediately and then stays open forever:
// the verdict phase completes, the streaming phase stalls.
function openSseResponse(firstLine) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`${firstLine}\n`))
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

// A scripted Infinall upstream. `events(runId, attemptNo)` decides what
// the events GET returns for each run; every other endpoint behaves.
function makeFakeWorld({ events }) {
  const posts = []
  let refreshCount = 0
  let runSeq = 0
  const fetchFn = async (input, init = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input), BASE)
    if (url.pathname.endsWith("/auth/refresh")) {
      refreshCount += 1
      return new Response(JSON.stringify({ data: { accessToken: `acc_test_${refreshCount}` } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    }
    if (url.pathname.endsWith("/chat/api/chat")) {
      const form = init.body
      posts.push({
        conversationId: form.get("conversation_id"),
        message: form.get("message"),
        history: form.get("history"),
        model: form.get("model"),
        title: form.get("title")
      })
      runSeq += 1
      return new Response(JSON.stringify({ run_id: `run_${runSeq}` }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    }
    const runMatch = url.pathname.match(/\/chat\/api\/runs\/([^/]+)\/events$/)
    if (runMatch) {
      return events(runMatch[1], posts.length)
    }
    throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
  }
  return { fetch: fetchFn, posts, refreshCount: () => refreshCount }
}

function makeAccount(fetchFn) {
  return {
    credential: { kind: "refresh", value: "rt_session_123456" },
    key: "test-account",
    opts: {},
    vault: null,
    userAgent: "test-agent/1.0",
    state: new Map(),
    singleFlight: async (_name, fn) => fn(),
    raw: fetchFn
  }
}

function makeCtx(fetchFn, { idleTimeoutMs = 120_000 } = {}) {
  const logs = []
  return {
    ctx: {
      opts: {},
      conversationSession: SESSION,
      cfg: { idleTimeoutMs },
      log: {
        warn: (...parts) => logs.push(["warn", parts.join(" ")]),
        debug: (...parts) => logs.push(["debug", parts.join(" ")])
      },
      signal: undefined,
      fetch: fetchFn
    },
    logs
  }
}

async function chat(account, ctx, messages, model = "claude-opus-5-5") {
  return infinallAdapter.chat(account, { model, messages }, ctx)
}

function recordOf(account) {
  return getInfinallConversation(account, SESSION)
}

describe("infinall conversation sessions: reuse + memory", () => {
  test("a follow-up reuses the same conversation and carries the first turn in its history", async () => {
    const world = makeFakeWorld({
      events: () => sseResponse(['data: "answer"', "data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    const first = await chat(account, ctx, [{ role: "user", content: "first question" }])
    expect(first.status).toBe(200)
    expect(await readAll(first)).toContain("answer")

    const second = await chat(account, ctx, [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" }
    ])
    expect(second.status).toBe(200)
    expect(await readAll(second)).toContain("answer")

    // Same conversation, not a new chat.
    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    expect(world.posts[0].conversationId.startsWith("conversation-")).toBe(true)

    // MEMORY: the second request carries the whole first turn forward —
    // the model sees what is in progress, it does not start empty.
    const history = JSON.parse(world.posts[1].history)
    expect(history).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" }
    ])
    expect(world.posts[1].message).toBe("second question")

    // One conversation, idle, two completed turns; the token was exchanged once.
    const snapshot = infinallConversationSnapshot(recordOf(account))
    expect(snapshot.state).toBe("idle")
    expect(snapshot.turns).toBe(2)
    expect(snapshot.inFlight).toBeNull()
    expect(world.refreshCount()).toBe(1)
  })

  test("switching models, unrelated prompts, and compacted history keep one sidebar chat", async () => {
    const world = makeFakeWorld({ events: () => sseResponse(['data: "ok"', "data: [DONE]"]) })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    await readAll(await chat(account, ctx, [{ role: "user", content: "first task" }]))
    await readAll(await chat(account, ctx, [{ role: "user", content: "an unrelated task" }], "Kimi-K3.1-Pro"))
    await readAll(await chat(account, ctx, [
      { role: "system", content: "Compacted history" },
      { role: "user", content: "pick up from the checkpoint" }
    ]))

    expect(world.posts).toHaveLength(3)
    expect(new Set(world.posts.map((post) => post.conversationId)).size).toBe(1)
    expect(new Set(world.posts.map((post) => post.title)).size).toBe(1)
    expect(world.posts[0].title).toMatch(/^OpenCode \/ Magpie · [a-f0-9]{8}$/)
    expect(world.posts[1].model).toBe("Kimi-K3.1-Pro")
    expect(JSON.parse(world.posts[1].history)).toEqual([])
    expect(world.posts[2].message).toContain("Compacted history")
  })

  test("two failed attempts do not replace the conversation on the next request", async () => {
    const world = makeFakeWorld({ events: (id) => id === "run_3"
      ? sseResponse(['data: "recovered"', "data: [DONE]"])
      : sseResponse(["data: [DONE]"]) })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    const failed = await chat(account, ctx, [{ role: "user", content: "first request" }])
    expect(failed.status).toBe(502)
    expect(recordOf(account).state).toBe("dead")
    const recovered = await chat(account, ctx, [{ role: "user", content: "another request" }])
    expect(await readAll(recovered)).toContain("recovered")
    expect(world.posts).toHaveLength(3)
    expect(new Set(world.posts.map((post) => post.conversationId)).size).toBe(1)
    expect(recordOf(account).state).toBe("idle")
  })

  test("a dead stream marks the conversation stuck, refreshes once, then dies (exactly 2 posts)", async () => {
    const world = makeFakeWorld({ events: () => hangingSseResponse() })
    const account = makeAccount(world.fetch)
    const { ctx, logs } = makeCtx(world.fetch, { idleTimeoutMs: 50 })

    const res = await chat(account, ctx, [{ role: "user", content: "answer, if you can" }])
    expect(res.status).toBe(502)
    const data = await res.json()
    expect(data.error.message).toContain("produced no answer")
    expect(data.error.message).toContain("idle-timeout")
    expect(data.error.message).toContain("one conversation refresh and retry")
    expect(data.error.message).toContain("no new chat was opened")

    // Exactly one refresh retry: two chat POSTs, no loop, same id.
    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)

    // The state machine ran the whole path and ended dead.
    const slot = recordOf(account)
    expect(slot.state).toBe("dead")
    const path = slot.transitions.map((t) => `${t.from}->${t.to}`)
    expect(path).toContain("idle->answering")
    expect(path).toContain("answering->stuck")
    expect(path).toContain("stuck->refreshing")
    expect(path).toContain("refreshing->dead")
    expect(slot.transitions.find((t) => t.to === "stuck").reason).toBe("idle-timeout")
    expect(infinallConversationSnapshot(recordOf(account)).inFlight).toBeNull()
    // The transitions were logged (redacted: short id only, no content).
    const warned = logs.filter(([level]) => level === "warn").map(([, line]) => line)
    expect(warned.some((line) => line.includes("-> stuck"))).toBe(true)
    expect(warned.some((line) => line.includes("-> refreshing"))).toBe(true)
    expect(warned.some((line) => line.includes("-> dead"))).toBe(true)
    expect(warned.join(" ")).not.toContain("answer, if you can")
  })

  test("an empty answer refreshes once and the retry succeeds, preserving conversation and memory", async () => {
    const world = makeFakeWorld({
      events: (runId) =>
        runId === "run_1"
          ? sseResponse(["data: [DONE]"])
          : sseResponse(['data: "Hello"', "data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    const res = await chat(account, ctx, [{ role: "user", content: "say hello" }])
    expect(res.status).toBe(200)
    expect(await readAll(res)).toContain("Hello")

    // Exactly one refresh retry.
    expect(world.posts).toHaveLength(2)
    // MEMORY: the refresh re-sends the IDENTICAL request — same
    // conversation, same message, same history, same model. A refresh
    // that wiped the memory would be as bad as a new chat.
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    expect(world.posts[1].message).toBe(world.posts[0].message)
    expect(world.posts[1].history).toBe(world.posts[0].history)
    expect(world.posts[1].model).toBe(world.posts[0].model)

    const slot = recordOf(account)
    expect(slot.state).toBe("idle")
    expect(slot.turns).toBe(1)
    const path = slot.transitions.map((t) => `${t.from}->${t.to}`)
    expect(path).toContain("answering->stuck")
    expect(path).toContain("stuck->refreshing")
    expect(path).toContain("refreshing->idle")
    expect(slot.transitions.find((t) => t.to === "stuck").reason).toBe("empty")
  })

  test("a retry that also returns empty fails closed with a precise error and no new chat", async () => {
    const world = makeFakeWorld({
      events: () => sseResponse(["data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    const res = await chat(account, ctx, [{ role: "user", content: "say hello" }])
    expect(res.status).toBe(502)
    const data = await res.json()
    expect(data.error.message).toContain("produced no answer")
    expect(data.error.message).toContain("empty")
    expect(data.error.message).toContain("one conversation refresh and retry")
    expect(data.error.message).toContain("no new chat was opened")

    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    expect(recordOf(account).state).toBe("dead")
  })

  test("a run error event refreshes once, then fails closed", async () => {
    const world = makeFakeWorld({
      events: () =>
        sseResponse(['data: {"type":"error","message":"boom"}', "data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    const res = await chat(account, ctx, [{ role: "user", content: "hi" }])
    expect(res.status).toBe(502)
    const data = await res.json()
    expect(data.error.message).toContain("run-error")

    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    expect(recordOf(account).state).toBe("dead")
  })

  test("a stream that stalls after the verdict marks the conversation stuck (no retry after commit)", async () => {
    const world = makeFakeWorld({
      events: () => openSseResponse(`data: "${"x".repeat(200)}"`)
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch, { idleTimeoutMs: 50 })

    const res = await chat(account, ctx, [{ role: "user", content: "long answer please" }])
    expect(res.status).toBe(200)
    const joined = await readAll(res)
    expect(joined).toContain("x".repeat(200))
    // The stall is surfaced inside the stream, as before.
    expect(joined).toContain('"code":"STREAM_TRUNCATED"')
    expect(joined).not.toContain('"finish_reason":"stop"')

    // No retry after commit: exactly one chat POST.
    expect(world.posts).toHaveLength(1)
    // …but the conversation is honestly stuck for the next request.
    const slot = recordOf(account)
    expect(slot.state).toBe("stuck")
    expect(slot.transitions.find((t) => t.to === "stuck").reason).toBe("idle-timeout")
    expect(infinallConversationSnapshot(recordOf(account)).inFlight).toBeNull()
  })

  test("a stuck conversation heals when its next turn answers", async () => {
    const world = makeFakeWorld({
      events: (runId) =>
        runId === "run_1"
          ? openSseResponse(`data: "${"y".repeat(200)}"`)
          : sseResponse(['data: "recovered"', "data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch, { idleTimeoutMs: 50 })

    const first = await chat(account, ctx, [{ role: "user", content: "long answer please" }])
    expect(first.status).toBe(200)
    await readAll(first)
    expect(recordOf(account).state).toBe("stuck")

    // The follow-up reuses the stuck thread (same id) and heals it.
    const second = await chat(account, ctx, [
      { role: "user", content: "long answer please" },
      { role: "assistant", content: "y".repeat(200) },
      { role: "user", content: "and now?" }
    ])
    expect(second.status).toBe(200)
    expect(await readAll(second)).toContain("recovered")
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    const slot = recordOf(account)
    expect(slot.state).toBe("idle")
    expect(slot.turns).toBe(1)
  })

  test("a late answer does not affect the completed state of a newer run", async () => {
    let startOlder
    const olderStarted = new Promise((resolve) => { startOlder = resolve })
    let finishOlder
    const world = makeFakeWorld({
      events: (id) => {
        if (id !== "run_1") return sseResponse(['data: "new reply"', "data: [DONE]"])
        return new Response(new ReadableStream({
          start(controller) {
            finishOlder = () => {
              controller.enqueue(new TextEncoder().encode('data: "older reply"\ndata: [DONE]\n'))
              controller.close()
            }
            startOlder()
          }
        }))
      }
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)
    const first = [{ role: "user", content: "first question" }]
    const next = [...first, { role: "user", content: "follow-up" }]
    const older = chat(account, ctx, first)
    await olderStarted
    expect(await readAll(await chat(account, ctx, next))).toContain("new reply")
    finishOlder()
    expect(await readAll(await older)).toContain("older reply")
    const slot = recordOf(account)
    expect(world.posts[0].conversationId).toBe(world.posts[1].conversationId)
    expect(slot.state).toBe("idle")
    expect(slot.turns).toBe(2)
  })

  test("a short answer finishes at DONE without waiting for upstream EOF", async () => {
    let cancelled = false
    const world = makeFakeWorld({
      events: () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: "short reply"\ndata: [DONE]\n\n'))
        },
        cancel() { cancelled = true }
      }))
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch, { idleTimeoutMs: 80 })
    const payload = await readAll(await chat(account, ctx, [{ role: "user", content: "hello" }]))
    expect(payload).toContain("short reply")
    expect(payload).not.toContain("upstream_error")
    expect(cancelled).toBe(true)
    expect(recordOf(account).state).toBe("idle")
  })

  test("concurrent turns all use exactly one conversation", async () => {
    const world = makeFakeWorld({
      events: () => sseResponse(['data: "ok"', "data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    const [a, b] = await Promise.all([
      chat(account, ctx, [{ role: "user", content: "parallel one" }]),
      chat(account, ctx, [{ role: "user", content: "parallel two" }])
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    await readAll(a)
    await readAll(b)

    expect(new Set(world.posts.map((post) => post.conversationId)).size).toBe(1)
  })
})

describe("Infinall scoped conversation identity", () => {
  test("a recreated account context and newly exchanged token preserve the wire ID", async () => {
    const world = makeFakeWorld({ events: () => sseResponse(['data: "ok"', "data: [DONE]"]) })
    const { ctx } = makeCtx(world.fetch)
    const before = makeAccount(world.fetch)
    const after = makeAccount(world.fetch)
    await readAll(await chat(before, ctx, [{ role: "user", content: "before restart" }]))
    await readAll(await chat(after, ctx, [{ role: "user", content: "after restart" }]))
    expect(world.refreshCount()).toBe(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    expect(recordOf(before)).not.toBe(recordOf(after))
  })

  test("the ID is stable across URL normalization and isolated by credential and endpoint", () => {
    const first = makeAccount(null)
    const different = makeAccount(null)
    different.credential = { ...different.credential, value: "rt_other_account_456" }
    const firstId = infinallConversationId(first, SESSION)
    expect(firstId).toMatch(/^conversation-[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(firstId).not.toBe(infinallConversationId(different, SESSION))
    first.opts.apiBase = "https://API.INFINALL.AI/api/v1/"
    expect(firstId).toBe(infinallConversationId(first, SESSION))
    first.opts.apiBase = BASE
    expect(firstId).not.toBe(infinallConversationId(first, SESSION))
  })

  test("the snapshot does not expose the full ID or credential", () => {
    const account = makeAccount(null)
    const record = recordOf(account)
    const snapshot = infinallConversationSnapshot(record)
    expect(snapshot.id).toMatch(/^…[0-9a-f]{8}$/)
    expect(JSON.stringify(snapshot)).not.toContain(record.id)
    expect(JSON.stringify(snapshot)).not.toContain(account.credential.value)
  })

  test("InfinallNoAnswerError carries its reason and code", () => {
    const error = new InfinallNoAnswerError("empty")
    expect(error.code).toBe("INFINALL_NO_ANSWER")
    expect(error.reason).toBe("empty")
    expect(error).toBeInstanceOf(Error)
  })
})


describe("Infinall multi-agent routing", () => {
  test("the host session hook separates agents even with identical input and keeps each retry in its own chat", async () => {
    const world = makeFakeWorld({ events: (id) => id === "run_3"
      ? sseResponse(["data: [DONE]"])
      : sseResponse(['data: "ok"', "data: [DONE]"]) })
    const original = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/chat/api/models")) return Response.json({ models: [{ id: "claude-opus-5-5" }] })
      const headers = new Headers(init.headers)
      expect(headers.has("x-multiverse-conversation-id")).toBe(false)
      expect(headers.has("x-opencode-session")).toBe(false)
      return world.fetch(input, init)
    }
    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE, vault: false })
      const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_session_123456" }))
      const run = async (sessionID, prompt, useHook = true) => {
        const output = { headers: {} }
        if (useHook) {
          await hooks["chat.headers"]({ sessionID, model: { providerID: "infinall" } }, output)
          expect(output.headers["x-multiverse-conversation-id"]).toBe(sessionID)
        } else output.headers["x-opencode-session"] = sessionID
        const url = `${BASE}/chat/completions`
        const request = new Request(url, {
          method: "POST", headers: output.headers,
          body: JSON.stringify({ messages: [{ role: "user", content: prompt }] })
        })
        expect(await readAll(await loaded.fetch(request))).toContain("ok")
      }
      const other = { headers: {} }
      await hooks["chat.headers"]({ sessionID: "agent-a", model: { providerID: "arena" } }, other)
      expect(other.headers).toEqual({})
      await run("agent-a", "same input")
      await run("agent-b", "same input")
      await run("agent-a", "compacted follow-up", false)
      expect(world.posts).toHaveLength(4)
      const [a, b, firstAttempt, retry] = world.posts
      expect(a.conversationId).not.toBe(b.conversationId)
      expect(a.title).not.toBe(b.title)
      expect(firstAttempt.conversationId).toBe(a.conversationId)
      expect(retry.conversationId).toBe(a.conversationId)
      expect(JSON.parse(b.history)).toEqual([])
    } finally {
      globalThis.fetch = original
    }
  })

  test("two host agent names sharing a session get separate stable chats and local hints stay local", async () => {
    const original = globalThis.fetch
    const world = makeFakeWorld({ events: () => sseResponse(['data: "ok"', "data: [DONE]"]) })
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init.headers)
      expect(headers.has("x-multiverse-agent-scope")).toBe(false)
      expect(headers.has("x-multiverse-conversation-id")).toBe(false)
      if (String(input).endsWith("/chat/api/models")) return Response.json({ models: [{ id: "claude-opus-5-5" }] })
      return world.fetch(input, init)
    }
    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE, vault: false })
      const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_session_123456" }))
      for (const agent of ["کدنویس", "بازبین", "کدنویس", undefined]) {
        const output = { headers: { "x-multiverse-agent-scope": "a".repeat(64) } }
        await hooks["chat.headers"]({ sessionID: "shared-session", agent, model: { providerID: "infinall" } }, output)
        if (agent) expect(output.headers["x-multiverse-agent-scope"]).toMatch(/^[a-f0-9]{64}$/)
        else expect(output.headers["x-multiverse-agent-scope"]).toBeUndefined()
        expect(await readAll(await loaded.fetch(`${BASE}/chat/completions`, {
          method: "POST", headers: output.headers,
          body: JSON.stringify({ messages: [{ role: "user", content: "identical request" }] })
        }))).toContain("ok")
      }
      expect(world.posts).toHaveLength(4)
      const [first, second, next, unnamed] = world.posts.map((request) => request.conversationId)
      expect(first).not.toBe(second)
      expect(first).toBe(next)
      expect(unnamed).not.toBe(first)
      expect(unnamed).not.toBe(second)
    } finally {
      globalThis.fetch = original
    }
  })

  test("without a session hint, only unambiguous transcript extensions reuse a chat", async () => {
    const world = makeFakeWorld({ events: () => sseResponse(['data: "ok"', "data: [DONE]"]) })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)
    delete ctx.conversationSession
    const user = (content) => ({ role: "user", content })
    const run = async (messages, model) => readAll(await chat(account, ctx, messages, model))
    await run([user("task A")])
    await run([user("task B")])
    await run([{ role: "system", content: "new instructions" }, user("task A"),
      { role: "assistant", content: "ok" }, user("follow up")], "Kimi-K3.1-Pro")
    await run([user("task B")])
    await run([user("task B"), { role: "assistant", content: "ok" }, user("ambiguous follow-up")])
    const [a, b, extendedA, duplicateB, ambiguous] = world.posts.map((post) => post.conversationId)
    expect(a).not.toBe(b)
    expect(extendedA).toBe(a)
    expect(new Set([a, b, duplicateB, ambiguous]).size).toBe(4)
  })
})

describe("Infinall tool-format recovery", () => {
  const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }]
  const echo = '[Called lookup({"key":"stale"})]'
  const done = (text) => sseResponse([`data: ${JSON.stringify(text)}`, "data: [DONE]"])
  const valid = '```json\n{"status":"need_tool","calls":[{"name":"lookup","arguments":{"key":"current"}}]}\n```'
  const run = (account, ctx) => infinallAdapter.chat(account, {
    messages: [{ role: "user", content: "Look up the current label." }],
    tools,
    stream: true
  }, ctx)
  const frames = (text) => text.split("\n\n").filter((frame) => frame.startsWith("data: {"))
    .map((frame) => JSON.parse(frame.slice(6)).choices[0])

  test("repairs an echoed marker once on the same chat and emits only the validated tool in SSE", async () => {
    const world = makeFakeWorld({ events: (id) => done(id === "run_1" ? echo : valid) })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)
    const response = await run(account, ctx)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const text = await readAll(response)
    expect(text).not.toContain("stale")
    expect(text).toContain("data: [DONE]\n\n")
    const chunks = frames(text)
    const emitted = chunks.flatMap((chunk) => chunk.delta.tool_calls ?? [])
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ index: 0, type: "function", function: { name: "lookup" } })
    expect(JSON.parse(emitted[0].function.arguments)).toEqual({ key: "current" })
    expect(chunks.at(-1).finish_reason).toBe("tool_calls")
    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    expect(world.posts[1].message).toContain("The previous reply did not use the tool format")
    expect(world.posts[1].message).not.toContain("stale")
    expect(world.posts[1].message).toContain("Look up the current label.")
  })

  test("two malformed replies return a clear error rather than a tool call or an endless retry", async () => {
    const world = makeFakeWorld({ events: () => done(echo) })
    const { ctx } = makeCtx(world.fetch)
    const response = await run(makeAccount(world.fetch), ctx)
    expect(response.status).toBe(502)
    const payload = await response.json()
    expect(payload.error.message).toContain("No tool call was sent")
    expect(payload.error.message).not.toContain("stale")
    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
  })

  test("text-only turns do not commit a long legacy marker before the normal streaming threshold", async () => {
    const marker = `[Called lookup({"key":"${"stale".repeat(60)}"})]`
    const world = makeFakeWorld({ events: (id) => id === "run_1"
      ? sseResponse([
        `data: ${JSON.stringify(marker.slice(0, 220))}`,
        `data: ${JSON.stringify(marker.slice(220))}`,
        "data: [DONE]"
      ])
      : done("Here is the summary without tools.") })
    const { ctx } = makeCtx(world.fetch)
    const response = await chat(makeAccount(world.fetch), ctx, [{ role: "user", content: "Summarize, please." }])
    expect(response.status).toBe(200)
    const output = await readAll(response)
    expect(output).not.toContain("stale")
    expect(output).toContain("Here is the summary without tools.")
    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    expect(world.posts[1].message).toContain("No tools are available in this turn")
    expect(world.posts[1].message).not.toContain("need_tool")
  })

  test("an echoed previous-tool summary also retries without executing anything", async () => {
    const world = makeFakeWorld({ events: (id) => done(id === "run_1" ? "[Previous tool use: lookup]" : "A clean answer.") })
    const { ctx } = makeCtx(world.fetch)
    const chunks = frames(await readAll(await run(makeAccount(world.fetch), ctx)))
    expect(chunks.map((chunk) => chunk.delta.content ?? "").join("")).toBe("A clean answer.")
    expect(chunks.some((chunk) => chunk.delta.tool_calls)).toBe(false)
    expect(chunks.at(-1).finish_reason).toBe("stop")
    expect(world.posts).toHaveLength(2)
  })

  test("a stalled marker is repaired, and prose that merely discusses a tool is returned normally", async () => {
    const prose = 'The label is displayed like `[Called lookup({})]`, but no lookup is needed.'
    const world = makeFakeWorld({ events: (id) => id === "run_1"
      ? openSseResponse(`data: ${JSON.stringify(echo)}`)
      : done(prose) })
    const { ctx } = makeCtx(world.fetch, { idleTimeoutMs: 40 })
    const response = await run(makeAccount(world.fetch), ctx)
    const chunks = frames(await readAll(response))
    expect(chunks.map((chunk) => chunk.delta.content ?? "").join("")).toBe(prose)
    expect(chunks.at(-1).finish_reason).toBe("stop")
    expect(chunks.some((chunk) => chunk.delta.tool_calls)).toBe(false)
    expect(world.posts).toHaveLength(2)
    expect(world.posts[1].message).toContain("The previous reply did not use the tool format")
  })
})

test("Infinall guards racing and delivered tool turns without replaying their SSE or JSON", async () => {
  const original = globalThis.fetch
  let announceUpstream
  let finishUpstream
  const entered = new Promise((resolve) => { announceUpstream = resolve })
  const release = new Promise((resolve) => { finishUpstream = resolve })
  const toolReply = '```json\n{"status":"need_tool","calls":[{"name":"lookup","arguments":{}}]}\n```'
  const world = makeFakeWorld({ events: async (id) => {
    if (id === "run_1") {
      announceUpstream()
      await release
    }
    const text = id === "run_2" ? "Plain reply, no tools issued." : toolReply
    return sseResponse([`data: ${JSON.stringify(text)}`, "data: [DONE]"])
  } })
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init.headers)
    expect(headers.has("x-multiverse-tool-turn-key")).toBe(false)
    if (String(input).endsWith("/chat/api/models")) return Response.json({ models: [{ id: "claude-opus-5-5" }] })
    return world.fetch(input, init)
  }
  try {
    const hooks = await InfinallAuthPlugin({}, { apiBase: BASE, vault: false })
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_session_123456" }))
    const run = (key, scope = "session-a", stream = true) => loaded.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "x-multiverse-conversation-id": scope, "x-multiverse-tool-turn-key": key },
      body: JSON.stringify({ model: "claude-opus-5-5", stream,
        messages: [{ role: "user", content: "Look up a label." }],
        tools: [{ type: "function", function: { name: "lookup" } }]
      })
    })
    expect((await run("bad key")).status).toBe(400)
    expect((await run("turn", "")).status).toBe(400)
    const first = run("turn")
    await entered
    const racing = await run("turn")
    expect(racing.status).toBe(409)
    expect((await racing.json()).error.code).toBe("tool_turn_in_flight")
    finishUpstream()
    expect(await (await first).text()).toContain('"tool_calls"')
    const replay = await run("turn")
    expect(replay.status).toBe(409)
    expect((await replay.json()).error.code).toBe("tool_turn_already_issued")
    expect(world.posts).toHaveLength(1)
    expect(await (await run("turn", "session-b", false)).text()).toContain("Plain reply")
    const next = await (await run("turn", "session-b", false)).json()
    expect(next.choices[0].finish_reason).toBe("tool_calls")
    expect((await run("turn", "session-b", false)).status).toBe(409)
    expect(world.posts).toHaveLength(3)
    expect(world.posts[0].conversationId).not.toBe(world.posts[1].conversationId)
  } finally {
    finishUpstream()
    globalThis.fetch = original
  }
})

test("ten concurrent chats exchange one expired credential and keep the rotated token despite vault failure", async () => {
  const original = globalThis.fetch
  const world = makeFakeWorld({ events: () => sseResponse(['data: "ok"', "data: [DONE]"]) })
  let refreshes = 0
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input), BASE).pathname
    if (path.endsWith("/auth/refresh")) {
      refreshes += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return Response.json({ data: { accessToken: "fixture-access" } }, {
        headers: { "set-cookie": "refresh_token=rt_rotated_fixture; Path=/; HttpOnly" }
      })
    }
    if (path.endsWith("/chat/api/models")) return Response.json({ models: [{ id: "claude-opus-5-5" }] })
    return world.fetch(input, init)
  }
  const hooks = await InfinallAuthPlugin({}, { apiBase: BASE, vault: false })
  const auth = { type: "oauth", refresh: "rt_session_123456", access: "fixture-expired" }
  try {
    const loaded = await hooks.auth.loader(async () => auth)
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => loaded.fetch(`${BASE}/chat/completions`, {
      method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: `request ${i}` }] })
    }).then(readAll)))
    expect(results.every((text) => text.includes("ok"))).toBe(true)
    expect(refreshes).toBe(1)
    expect((await hooks.auth.refresh(auth)).refresh).toBe("rt_rotated_fixture")
    const account = makeAccount(globalThis.fetch)
    account.vault = { set() { throw new Error("fixture write failed") } }
    expect(await infinallAdapter.accessToken(account)).toBe("fixture-access")
    expect(account.state.get("refreshToken")).toBe("rt_rotated_fixture")
  } finally {
    globalThis.fetch = original
  }
})

test("a fifty-turn Infinall chat trims old history while retaining the instructions and four most recent turns", async () => {
  const world = makeFakeWorld({ events: () => sseResponse(['data: "ok"', "data: [DONE]"]) })
  const account = makeAccount(world.fetch)
  const { ctx } = makeCtx(world.fetch)
  ctx.opts.historyBudgetBytes = 8192
  const messages = [{ role: "system", content: "Preserve exactly: rules" }]
  for (let i = 0; i < 50; i++) {
    messages.push({ role: "user", content: `question-${i}: ${"x".repeat(300)}` })
    if (i !== 49) messages.push({ role: "assistant", content: `answer-${i}: ${"y".repeat(200)}` })
  }
  expect(await readAll(await chat(account, ctx, messages))).toContain("ok")
  const post = world.posts[0]
  expect(post.history).toContain("Preserve exactly: rules")
  expect(post.history).toContain("historical messages omitted")
  expect(post.history).not.toContain("question-1:")
  for (const i of [46, 47, 48]) {
    expect(post.history).toContain(messages[1 + i * 2].content)
    expect(post.history).toContain(messages[2 + i * 2].content)
  }
  expect(post.message).toBe(messages.at(-1).content)
})

test("an Infinall tool block without the stream terminal never becomes a tool call", async () => {
  const world = makeFakeWorld({ events: () => sseResponse([
    `data: ${JSON.stringify('```json\n{"status":"need_tool","calls":[{"name":"lookup","arguments":{}}]}\n```')}`
  ]) })
  const account = makeAccount(world.fetch)
  const { ctx } = makeCtx(world.fetch)
  const reply = await infinallAdapter.chat(account, {
    messages: [{ role: "user", content: "look it up" }], tools: [{ function: { name: "lookup" } }]
  }, ctx)
  expect(reply.status).toBe(502)
  expect((await reply.json()).error.code).toBe("STREAM_TRUNCATED")
  expect(world.posts).toHaveLength(1)
})

test("a disconnected Infinall stream resumes the same run only after verifying its exact prefix", async () => {
  const long = "once:" + "a".repeat(180)
  const encoder = new TextEncoder()
  let reads = 0
  const world = makeFakeWorld({ events: (id) => {
    expect(id).toBe("run_1")
    reads++
    if (reads === 2) return sseResponse([`data: ${JSON.stringify(long)}`, 'data: "last segment"', "data: [DONE]"])
    let pulled = false
    return new Response(new ReadableStream({ pull(controller) {
      if (pulled) controller.error(new TypeError("fixture socket closed"))
      else controller.enqueue(encoder.encode(`data: ${JSON.stringify(long)}\n\n`))
      pulled = true
    } }))
  } })
  const { ctx } = makeCtx(world.fetch)
  const answer = await readAll(await chat(makeAccount(world.fetch), ctx, [{ role: "user", content: "continue" }]))
  expect(answer.split("once:")).toHaveLength(2)
  expect(answer).toContain("last segment")
  expect(answer).not.toContain("STREAM_TRUNCATED")
  expect(world.posts).toHaveLength(1)
  expect(reads).toBe(2)
})

test("Infinall reports malformed start fields and preserves Retry-After without re-posting or exposing response bodies", async () => {
  const world = makeFakeWorld({ events: () => { throw new Error("events must not be called") } })
  let mode = "drift"
  let posts = 0
  const fetch = (input, init) => {
    if (!String(input).endsWith("/chat/api/chat")) return world.fetch(input, init)
    posts++
    return mode === "drift" ? Response.json({ renamed_run: "fixture" }) :
      new Response("private raw provider body", { status: 503, headers: { "retry-after": "30" } })
  }
  const account = makeAccount(fetch)
  const { ctx } = makeCtx(fetch)
  const messages = [{ role: "user", content: "Check response contracts" }]
  const drift = await chat(account, ctx, messages)
  expect(drift.status).toBe(502)
  expect((await drift.json()).error).toMatchObject({ code: "PROTOCOL_DRIFT" })
  expect(posts).toBe(1)
  mode = "busy"
  const busy = await chat(account, ctx, messages)
  expect(busy.status).toBe(503)
  expect(busy.headers.get("retry-after")).toBe("30")
  const error = (await busy.json()).error
  expect(error.code).toBe("UPSTREAM_BUSY")
  expect(error.message).not.toContain("private raw provider body")
  expect(posts).toBe(2)
})
