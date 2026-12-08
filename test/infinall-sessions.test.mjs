// test/infinall-sessions.test.mjs
//
// Infinall conversation sessions (v2.8.0): one active conversation per
// account, full-history memory preserved across reuse and across the
// single refresh retry, a hard cap of 2 conversations, stuck detection,
// and exactly one refresh retry. The defect: every chat() call used to
// mint a fresh `conversation-<random>` id, so the site recorded one
// brand-new sidebar chat per request — 20+ in a few minutes — and each
// of those chats was memory-less.
//
// These tests call infinallAdapter.chat directly with a hand-built fake
// account (the registry's AccountContext shape), so the per-account
// store in account.state is observable after each turn.

import { describe, expect, test } from "bun:test"
import {
  infinallAdapter,
  hashInfinallTranscript,
  getInfinallConversationStore,
  resolveInfinallConversation,
  pickInfinallConversation,
  infinallConversationSnapshot,
  InfinallNoAnswerError,
  INFINALL_CONVERSATION_LIMIT
} from "../src/adapters/infinall.mjs"

const BASE = "https://api.infinall.test/api/v1"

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
      return new Response(JSON.stringify({ data: { accessToken: "acc_test_1" } }), {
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

function storeOf(account) {
  return getInfinallConversationStore(account)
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

    // One slot, idle, two completed turns; the token was exchanged once.
    const snapshot = infinallConversationSnapshot(storeOf(account))
    expect(snapshot.slots).toHaveLength(1)
    expect(snapshot.slots[0].state).toBe("idle")
    expect(snapshot.slots[0].turns).toBe(2)
    expect(snapshot.inFlight).toBeNull()
    expect(world.refreshCount()).toBe(1)
  })

  test("an unrelated question opens a second conversation, and a third reuses the active one (cap 2)", async () => {
    const world = makeFakeWorld({
      events: () => sseResponse(['data: "ok"', "data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch)

    for (const question of ["alpha", "beta", "gamma"]) {
      const res = await chat(account, ctx, [{ role: "user", content: question }])
      expect(res.status).toBe(200)
      await readAll(res)
    }

    expect(world.posts).toHaveLength(3)
    const ids = world.posts.map((post) => post.conversationId)
    // Two distinct conversations at most — never a third chat.
    expect(new Set(ids).size).toBe(2)
    expect(ids[0]).not.toBe(ids[1])
    // The third distinct thread reuses the ACTIVE one (most recently used).
    expect(ids[2]).toBe(ids[1])
    expect(storeOf(account).slots).toHaveLength(2)
    expect(INFINALL_CONVERSATION_LIMIT).toBe(2)
  })

  test("a follow-up to a dead thread replaces the oldest dead one (exactly one replacement)", async () => {
    const world = makeFakeWorld({ events: () => hangingSseResponse() })
    const account = makeAccount(world.fetch)
    const { ctx } = makeCtx(world.fetch, { idleTimeoutMs: 50 })

    // Two threads, both driven dead (stuck turn + failed refresh retry).
    for (const question of ["alpha", "beta"]) {
      const res = await chat(account, ctx, [{ role: "user", content: question }])
      expect(res.status).toBe(502)
    }
    const deadIds = world.posts.map((post) => post.conversationId)
    expect(new Set(deadIds).size).toBe(2)
    const store = storeOf(account)
    expect(store.slots).toHaveLength(2)
    expect(store.slots.every((slot) => slot.state === "dead")).toBe(true)
    const oldestDead = store.slots[0].id

    // A follow-up to the oldest dead thread: it is replaced, not reused.
    const retry = await chat(account, ctx, [
      { role: "user", content: "alpha" },
      { role: "assistant", content: "alpha answer" },
      { role: "user", content: "alpha again" }
    ])
    expect(retry.status).toBe(502)
    const thirdIds = world.posts.slice(4).map((post) => post.conversationId)
    expect(thirdIds).toHaveLength(2)
    expect(thirdIds[0]).not.toBe(deadIds[0])
    expect(thirdIds[0]).not.toBe(deadIds[1])
    // Still exactly 2 slots: the oldest dead one is gone, one new one in.
    expect(store.slots).toHaveLength(2)
    expect(store.slots.map((slot) => slot.id)).not.toContain(oldestDead)
    expect(store.slots.map((slot) => slot.id)).toContain(thirdIds[0])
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
    const slot = storeOf(account).slots[0]
    expect(slot.state).toBe("dead")
    const path = slot.transitions.map((t) => `${t.from}->${t.to}`)
    expect(path).toContain("idle->answering")
    expect(path).toContain("answering->stuck")
    expect(path).toContain("stuck->refreshing")
    expect(path).toContain("refreshing->dead")
    expect(slot.transitions.find((t) => t.to === "stuck").reason).toBe("idle-timeout")
    expect(infinallConversationSnapshot(storeOf(account)).inFlight).toBeNull()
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

    const slot = storeOf(account).slots[0]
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
    expect(storeOf(account).slots[0].state).toBe("dead")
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
    expect(storeOf(account).slots[0].state).toBe("dead")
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
    expect(joined).toContain("Stream idle timeout after 50 ms")

    // No retry after commit: exactly one chat POST.
    expect(world.posts).toHaveLength(1)
    // …but the conversation is honestly stuck for the next request.
    const slot = storeOf(account).slots[0]
    expect(slot.state).toBe("stuck")
    expect(slot.transitions.find((t) => t.to === "stuck").reason).toBe("idle-timeout")
    expect(infinallConversationSnapshot(storeOf(account)).inFlight).toBeNull()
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
    expect(storeOf(account).slots[0].state).toBe("stuck")

    // The follow-up reuses the stuck thread (same id) and heals it.
    const second = await chat(account, ctx, [
      { role: "user", content: "long answer please" },
      { role: "assistant", content: "y".repeat(200) },
      { role: "user", content: "and now?" }
    ])
    expect(second.status).toBe(200)
    expect(await readAll(second)).toContain("recovered")
    expect(world.posts[1].conversationId).toBe(world.posts[0].conversationId)
    const slot = storeOf(account).slots[0]
    expect(slot.state).toBe("idle")
    expect(slot.turns).toBe(1)
  })

  test("a late answer cannot overwrite the newer transcript for the same slot", async () => {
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
    const slot = storeOf(account).slots[0]
    expect(world.posts[0].conversationId).toBe(world.posts[1].conversationId)
    expect(slot.hashes).toEqual(hashInfinallTranscript(next, "claude-opus-5-5"))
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
    expect(storeOf(account).slots[0].state).toBe("idle")
  })

  test("concurrent turns share the active conversation (cap holds)", async () => {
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

    expect(new Set(world.posts.map((post) => post.conversationId)).size).toBeLessThanOrEqual(2)
    expect(storeOf(account).slots.length).toBeLessThanOrEqual(2)
  })
})

describe("infinall conversation sessions: allocation (pure)", () => {
  function freshStore() {
    return { slots: [], activeId: null }
  }

  function chainOf(...texts) {
    return hashInfinallTranscript(
      texts.map((text) => ({ role: "user", content: text })),
      "claude-opus-5-5"
    )
  }

  test("the hash chain is deterministic and model-scoped", () => {
    const a = chainOf("one", "two")
    const b = chainOf("one", "two")
    expect(a).toEqual(b)
    expect(chainOf("one", "three")).not.toEqual(a)
    expect(
      hashInfinallTranscript(
        [{ role: "user", content: "one" }],
        "gpt-6.2-astra"
      )
    ).not.toEqual(
      hashInfinallTranscript(
        [{ role: "user", content: "one" }],
        "claude-opus-5-5"
      )
    )
  })

  test("pick matches only a strict append of one or two turns", () => {
    const store = freshStore()
    const first = resolveInfinallConversation(store, chainOf("q1"))
    const stored = first.record
    stored.hashes = chainOf("q1")

    // A follow-up: stored [q1] + assistant reply + new question.
    const followUp = hashInfinallTranscript(
      [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" }
      ],
      "claude-opus-5-5"
    )
    expect(pickInfinallConversation(store, followUp)?.id).toBe(stored.id)

    // The same transcript again is not a follow-up (nothing was added).
    expect(pickInfinallConversation(store, chainOf("q1"))).toBeNull()
    // A second user turn with no assistant reply in between IS still an
    // append (added = 1): it extends the thread.
    expect(pickInfinallConversation(store, chainOf("q1", "another"))?.id).toBe(stored.id)
    // A divergent history — the first turn differs — is a different
    // conversation.
    expect(pickInfinallConversation(store, chainOf("different-first", "q2"))).toBeNull()
    // Four added turns are not a follow-up to this thread.
    const long = hashInfinallTranscript(
      [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
        { role: "assistant", content: "a2" },
        { role: "user", content: "q3" }
      ],
      "claude-opus-5-5"
    )
    expect(pickInfinallConversation(store, long)).toBeNull()
  })

  test("a dead record never matches, and an expired one is pruned", () => {
    const store = freshStore()
    const first = resolveInfinallConversation(store, chainOf("q1"))
    first.record.hashes = chainOf("q1")
    first.record.state = "dead"
    const followUp = hashInfinallTranscript(
      [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" }
      ],
      "claude-opus-5-5"
    )
    expect(pickInfinallConversation(store, followUp)).toBeNull()

    const second = resolveInfinallConversation(store, chainOf("fresh"))
    second.record.hashes = chainOf("fresh")
    second.record.lastUsedAt = Date.now() - 25 * 60 * 60 * 1000
    expect(pickInfinallConversation(store, chainOf("fresh", "more"))).toBeNull()
    expect(store.slots).toHaveLength(1)
  })

  test("resolve replaces a dead slot before reusing a live one for a new thread", () => {
    const store = freshStore()
    const a = resolveInfinallConversation(store, chainOf("a"))
    a.record.hashes = chainOf("a")
    a.record.state = "dead"
    const b = resolveInfinallConversation(store, chainOf("b"))
    b.record.hashes = chainOf("b")

    const out = resolveInfinallConversation(store, chainOf("c"))
    expect(out.created).toBe(true)
    expect(out.replacedId).toBe(a.record.id)
    expect(store.slots).toHaveLength(2)
    expect(store.slots.map((slot) => slot.id)).not.toContain(a.record.id)
  })

  test("resolve reuses the active slot when both are live and nothing matches", () => {
    const store = freshStore()
    const a = resolveInfinallConversation(store, chainOf("a"))
    a.record.hashes = chainOf("a")
    const b = resolveInfinallConversation(store, chainOf("b"))
    b.record.hashes = chainOf("b")

    const out = resolveInfinallConversation(store, chainOf("c"))
    expect(out.created).toBe(false)
    expect(out.replacedId).toBeNull()
    expect(out.record.id).toBe(b.record.id)
    expect(store.activeId).toBe(b.record.id)
  })

  test("the snapshot is redacted: short ids only, no content", () => {
    const store = freshStore()
    const a = resolveInfinallConversation(store, chainOf("secret question"))
    a.record.hashes = chainOf("secret question")
    const snapshot = infinallConversationSnapshot(store)
    expect(JSON.stringify(snapshot)).not.toContain("secret question")
    expect(JSON.stringify(snapshot)).not.toContain(a.record.id)
    expect(snapshot.slots[0].id).toMatch(/^…[0-9a-f-]{8}$/)
    expect(snapshot.activeId).toBe(snapshot.slots[0].id)
  })

  test("getInfinallConversationStore fails safe on a broken or corrupt store", () => {
    expect(getInfinallConversationStore(null)).toBeNull()
    expect(getInfinallConversationStore({})).toBeNull()
    expect(
      getInfinallConversationStore({ state: { get() { throw new Error("boom") }, set() {} } })
    ).toBeNull()

    // A corrupt value under the key is replaced with a fresh store.
    const state = new Map()
    state.set("infinallConversations", { slots: "not-an-array" })
    const store = getInfinallConversationStore({ state })
    expect(store).not.toBeNull()
    expect(store.slots).toEqual([])
  })

  test("InfinallNoAnswerError carries its reason and code", () => {
    const error = new InfinallNoAnswerError("empty")
    expect(error.code).toBe("INFINALL_NO_ANSWER")
    expect(error.reason).toBe("empty")
    expect(error).toBeInstanceOf(Error)
  })
})

describe("infinall conversation sessions: fail-safe", () => {
  test("a corrupt store value is replaced and the chat still works", async () => {
    const world = makeFakeWorld({
      events: () => sseResponse(['data: "hi"', "data: [DONE]"])
    })
    const account = makeAccount(world.fetch)
    account.state.set("infinallConversations", { slots: [null] })
    const { ctx, logs } = makeCtx(world.fetch)

    const res = await chat(account, ctx, [{ role: "user", content: "hello" }])
    expect(res.status).toBe(200)
    expect(await readAll(res)).toContain("hi")
    expect(world.posts).toHaveLength(1)
    expect(world.posts[0].conversationId.startsWith("conversation-")).toBe(true)
    // The store was rebuilt and now holds the conversation.
    expect(storeOf(account).slots).toHaveLength(1)
    expect(logs.map(([, line]) => line).join(" ")).not.toContain("store unavailable")
  })
})
