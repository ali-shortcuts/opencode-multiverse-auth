import { describe, expect, test } from "bun:test"
import { ArenaAuthPlugin, InfinallAuthPlugin } from "../index.mjs"
import { readModelCatalogue } from "../src/core/models.mjs"

const ARENA_ID = "11111111-aaaa-2222-bbbb-333333333333"
const cases = [
  {
    name: "Arena",
    plugin: ArenaAuthPlugin,
    baseURL: "https://arena.test",
    endpoint: "/nextjs-api/model-catalog",
    auth: { type: "api", key: "base64-cookie-value-for-catalogue" },
    newAuth: { type: "api", key: "base64-cookie-value-for-other-catalogue" },
    fallback: "arena-direct",
    first: "01a141d8-c8f9-710a-bdf4-983605ae330c",
    next: ARENA_ID,
    payload: (id) => [{ arena: "text", complete: true, models: [{ id, publicName: "New public label" }] }]
  },
  {
    name: "Infinall",
    plugin: InfinallAuthPlugin,
    baseURL: "https://api.infinall.test/api/v1",
    endpoint: "/api/v1/chat/api/models",
    auth: { type: "api", key: "rt_refresh_catalogue" },
    newAuth: { type: "api", key: "rt_refresh_other_catalogue" },
    fallback: "Kimi-K3.1-Pro",
    first: "Live-First-Model",
    next: "Live-Next-Model",
    payload: (id) => ({ models: [{ id, name: "New public label" }, { id: "locked-model", locked: true }] })
  }
]

for (const lane of cases) {
  describe(`${lane.name} catalogue lifecycle`, () => {
    test("recovers from a failed cold start and shares the live list with SDK clients", async () => {
      const original = globalThis.fetch
      let attempts = 0
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith("/auth/refresh")) return Response.json({ data: { accessToken: "fixture-access" } })
        expect(url.pathname).toBe(lane.endpoint)
        const headers = new Headers(init.headers)
        expect(lane.name === "Arena" ? headers.get("cookie") : headers.get("authorization")).toBeTruthy()
        attempts += 1
        if (attempts === 1) return new Response(null, { status: 503 })
        return Response.json(lane.payload(lane.next))
      }
      try {
        const hooks = await lane.plugin({}, { apiBase: lane.baseURL, vault: false })
        const loaded = await hooks.auth.loader(async () => lane.auth)
        const listings = await Promise.all(Array.from({ length: 10 }, () => hooks.provider.models({ models: {} }, { auth: lane.auth })))
        for (const listing of listings) expect(listing[lane.fallback]).toBeDefined()
        expect(attempts).toBe(1)
        expect((await hooks.auth.action("refresh-models", async () => lane.auth)).ok).toBe(true)
        const result = await loaded.fetch(`${lane.baseURL}/models`)
        expect(await result.json()).toEqual({ object: "list", data: [
          { id: lane.next, object: "model", created: 0, owned_by: lane.name.toLowerCase() }
        ] })
        expect(attempts).toBe(2)
      } finally {
        globalThis.fetch = original
      }
    })

    test("replaces an expired snapshot, keeps the last good copy on failure and isolates accounts", async () => {
      const original = globalThis.fetch
      let attempts = 0
      let fail = false
      let id = lane.first
      globalThis.fetch = async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith("/auth/refresh")) return Response.json({ data: { accessToken: "fixture-access" } })
        expect(url.pathname).toBe(lane.endpoint)
        attempts += 1
        return fail ? Response.json({ broken: true }) : Response.json(lane.payload(id))
      }
      try {
        const hooks = await lane.plugin({}, { apiBase: lane.baseURL, modelsTtlMs: 0, vault: false })
        const models = (auth = lane.auth) => hooks.provider.models({}, { auth })
        expect(Object.keys(await models())).toEqual([lane.first])
        id = lane.next
        expect(Object.keys(await models())).toEqual([lane.next])
        fail = true
        expect(Object.keys(await models())).toEqual([lane.next])
        expect(Object.keys(await models())).toEqual([lane.next])
        expect(attempts).toBe(3)
        expect((await models(lane.newAuth))[lane.fallback]).toBeDefined()
        expect((await models(lane.newAuth))[lane.next]).toBeUndefined()
        expect(attempts).toBe(4)
      } finally {
        globalThis.fetch = original
      }
    })
  })
}

test("first Arena chat can resolve a new public label without polling the picker", async () => {
  const lane = cases[0]
  const original = globalThis.fetch
  let sent
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === lane.endpoint) return Response.json(lane.payload(lane.next))
    if (path.endsWith("/create-evaluation")) {
      sent = JSON.parse(init.body).modelAId
      return new Response('a0:"reply"\nad:{"finishReason":"stop"}\n')
    }
    throw new Error(`unexpected fixture route: ${path}`)
  }
  try {
    const hooks = await lane.plugin({}, { apiBase: lane.baseURL, allowMissingRecaptcha: true, vault: false })
    const loaded = await hooks.auth.loader(async () => lane.auth)
    const response = await loaded.fetch(`${lane.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "NEW PUBLIC LABEL", messages: [{ role: "user", content: "hello" }] })
    })
    expect(await response.text()).toContain("reply")
    expect(sent).toBe(lane.next)
  } finally {
    globalThis.fetch = original
  }
})

test("Infinall resolves a live display label to the exact case-sensitive ID on the wire", async () => {
  const lane = cases[1]
  const original = globalThis.fetch
  let sent
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === lane.endpoint) return Response.json(lane.payload(lane.next))
    if (path.endsWith("/auth/refresh")) return Response.json({ data: { accessToken: "fixture-access" } })
    if (path.endsWith("/chat/api/chat")) {
      sent = init.body.get("model")
      return Response.json({ run_id: "fixture-run" })
    }
    if (path.endsWith("/events")) return new Response('data: "reply"\ndata: [DONE]\n')
    throw new Error(`unexpected fixture route: ${path}`)
  }
  try {
    const hooks = await lane.plugin({}, { apiBase: lane.baseURL, vault: false })
    const loaded = await hooks.auth.loader(async () => lane.auth)
    const response = await loaded.fetch(`${lane.baseURL}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "New public label", messages: [{ role: "user", content: "hello" }] })
    })
    expect(await response.text()).toContain("reply")
    expect(sent).toBe(lane.next)
  } finally {
    globalThis.fetch = original
  }
})

test("catalogue reader cancels oversized and stalled bodies", async () => {
  let cancelled = 0
  const makeResponse = (text) => new Response(new ReadableStream({
    start(controller) { if (text) controller.enqueue(new TextEncoder().encode(text)) },
    cancel() { cancelled += 1 }
  }))
  expect(await readModelCatalogue(makeResponse("too large"), new AbortController().signal, 4)).toBeNull()
  const controller = new AbortController()
  const reading = readModelCatalogue(makeResponse(), controller.signal)
  controller.abort()
  await expect(reading).rejects.toThrow()
  expect(cancelled).toBe(2)
})

test("Infinall does not list bundled models instead of an explicitly all-locked account", async () => {
  const lane = cases[1]
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith("/auth/refresh")) return Response.json({ data: { accessToken: "fixture-access" } })
    expect(path).toBe(lane.endpoint)
    return Response.json({ models: [{ id: lane.fallback, locked: true }] })
  }
  try {
    const hooks = await lane.plugin({}, { apiBase: lane.baseURL, vault: false })
    const loaded = await hooks.auth.loader(async () => lane.auth)
    expect(Object.keys(await hooks.provider.models({}, { auth: lane.auth }))).toEqual([])
    expect(await (await loaded.fetch(`${lane.baseURL}/models`)).json()).toEqual({ object: "list", data: [] })
  } finally {
    globalThis.fetch = original
  }
})
