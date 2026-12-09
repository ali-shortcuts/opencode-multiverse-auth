import { expect, test } from "bun:test"
import { ArenaApiPlugin } from "../opencode.mjs"

const BASE = "https://api.arena.ai/v1"
const model = (id) => ({ id, object: "model" })
const getAuth = async () => ({ type: "api", key: "fixture-Arena-key-A" })

async function withGateway(handler, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const target = new URL(url)
    const headers = new Headers(init.headers)
    calls.push({ target, headers, method: init.method, body: init.body })
    expect(target.origin).toBe("https://api.arena.ai")
    expect(headers.get("cookie")).toBeNull()
    return handler(calls.at(-1))
  }
  try { await run(calls) } finally { globalThis.fetch = original }
}

test("official Arena only lists authenticated API models, isolates keys and does not invent fallback IDs", async () => {
  await withGateway(({ target, headers }) => {
    expect(target.pathname).toBe("/v1/models")
    const auth = headers.get("authorization")
    if (auth === "Bearer fixture-Arena-key-A") {
      return Response.json({ object: "list", data: [model("coding-router-preview"), model("Case/Direct-Model")] })
    }
    if (auth === "Bearer fixture-Arena-key-B") return Response.json({ object: "list", data: [] })
    return new Response(null, { status: 401 })
  }, async (calls) => {
    const hooks = await ArenaApiPlugin({}, { apiBase: "https://foreign.test", modelsPath: "/wrong" })
    expect(hooks.auth.provider).toBe("arena-api")
    expect(await hooks.provider.models({}, {})).toEqual({})
    expect(calls).toHaveLength(0)
    await expect(hooks.auth.loader(async () => ({ type: "api", key: "arena-auth-prod-v1=browser-cookie" }))).rejects.toThrow()
    await expect(hooks.auth.loader(async () => ({ type: "api", key: "base64-browser-session" }))).rejects.toThrow()
    const loaded = await hooks.auth.loader(getAuth)
    expect(loaded.baseURL).toBe(BASE)
    const models = await hooks.provider.models({}, { auth: await getAuth() })
    expect(Object.keys(models)).toEqual(["coding-router-preview", "Case/Direct-Model"])
    expect(models["coding-router-preview"]).toMatchObject({ tool_call: true, limit: { context: 1_000_000 } })
    expect(models["Case/Direct-Model"].tool_call).toBe(false)
    expect((await (await loaded.fetch(`${BASE}/models`)).json()).data.map(({ id }) => id)).toEqual(Object.keys(models))
    expect((await loaded.fetch(`${BASE}/models${"/".repeat(2048)}`)).status).toBe(200)
    expect(await hooks.provider.models({ models }, { auth: { type: "api", key: "fixture-Arena-key-B" } })).toEqual({})
    expect(await hooks.provider.models({ models }, { auth: { type: "api", key: "fixture-Arena-key-C" } })).toEqual({})
    expect(calls).toHaveLength(3)
  })
})

test("official Arena posts the selected model and preserves native tool streaming, with no web challenge", async () => {
  const sse = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n'
  await withGateway(({ target, body, headers }) => {
    expect(headers.get("authorization")).toBe("Bearer fixture-Arena-key-A")
    if (target.pathname === "/v1/models") return Response.json({ object: "list", data: [model("coding-router-preview")] })
    expect(target.pathname).toBe("/v1/chat/completions")
    expect(JSON.parse(body)).toEqual({ model: "coding-router-preview", messages: [], stream: true, tools: [{ type: "function", function: { name: "lookup" } }] })
    return new Response(sse, { headers: { "content-type": "text/event-stream", "x-arena-routing-mode": "router" } })
  }, async (calls) => {
    const hooks = await ArenaApiPlugin({}, { chatPath: "/not-allowed", recaptchaToken: "unused" })
    const loaded = await hooks.auth.loader(getAuth)
    const health = await hooks.auth.action("provider-health", getAuth)
    expect(health).toMatchObject({ ok: true, chat: "not-checked", modelCount: 1 })
    expect((await loaded.fetch("https://other.test/v1/chat/completions", { method: "POST" })).status).toBe(403)
    expect((await loaded.fetch(`${BASE}/not-allowed`)).status).toBe(404)
    const response = await loaded.fetch(new Request(`${BASE}/chat/completions`, {
      method: "POST", headers: { cookie: "ignored", authorization: "Bearer wrong" },
      body: JSON.stringify({ model: "coding-router-preview", messages: [], stream: true, tools: [{ type: "function", function: { name: "lookup" } }] })
    }))
    expect(await response.text()).toBe(sse)
    expect(response.headers.get("x-arena-routing-mode")).toBe("router")
    expect(calls.map(({ method }) => method)).toEqual(["GET", "POST"])
  })
})

test("official Arena distinguishes workspace restrictions, balance and rate limits; never redirects or retries", async () => {
  const responses = [
    [403, "organization_client_restricted"], [402, "paid_credits_required"], [429, "unknown_rate_code"], [307, null]
  ]
  await withGateway(({ target }) => {
    if (target.pathname === "/v1/models") return Response.json({ object: "list", data: [] })
    expect(target.pathname).toBe("/v1/chat/completions")
    const [status, code] = responses.shift()
    if (status === 307) return new Response(null, { status, headers: { location: `${BASE}/unexpected` } })
    return Response.json({ error: { code, message: "opaque private provider response" } }, { status, headers: { "retry-after": "5", "x-arena-trace-id": "trace-123" } })
  }, async (calls) => {
    const hooks = await ArenaApiPlugin({})
    const loaded = await hooks.auth.loader(getAuth)
    const send = () => loaded.fetch(`${BASE}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "coding-router-preview", messages: [] }) })
    for (const [status, code] of [[403, "organization_client_restricted"], [402, "paid_credits_required"], [429, "http_429"]]) {
      const response = await send()
      expect(response.status).toBe(status)
      const body = await response.json()
      expect(body.error.code).toBe(code)
      expect(body.error.message).not.toContain("opaque private")
      expect(response.headers.get("x-arena-trace-id")).toBe("trace-123")
      expect(response.headers.get("retry-after")).toBe("5")
    }
    expect((await send()).status).toBe(502)
    expect(calls.filter(({ method }) => method === "POST")).toHaveLength(4)
  })
})
