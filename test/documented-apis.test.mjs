import { expect, test } from "bun:test"
import { AskAIPlugin, GoogleGeminiPlugin } from "../opencode.mjs"
import { askaiAdapter } from "../src/adapters/askai.mjs"

const ASKAI_KEY = `sk_askai_${"a".repeat(24)}`
const GOOGLE_KEY = `AIza${"b".repeat(35)}`

async function withFetch(handler, run) {
  const original = globalThis.fetch
  const seen = []
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    const headers = new Headers(init.headers)
    seen.push({ url, init, headers })
    return handler({ url, init, headers, seen })
  }
  try { await run(seen) } finally { globalThis.fetch = original }
}

test("AskAI uses only its documented API, lists only plan-available models, and buffers stream requests honestly", async () => {
  await withFetch(({ url, headers, init }) => {
    expect(url.origin).toBe("https://askai.free")
    expect(headers.get("authorization")).toBe(`Bearer ${ASKAI_KEY}`)
    if (url.pathname === "/v1/models") {
      return Response.json({ object: "list", data: [
        { id: "claude-sonnet-5", available: true },
        { id: "chatgpt-6-astra", available: false }
      ] })
    }
    expect(url.pathname).toBe("/v1/chat/completions")
    expect(JSON.parse(init.body).stream).toBe(false)
    return Response.json({ id: "cmpl-1", model: "claude-sonnet-5", choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { total_tokens: 4 } })
  }, async (seen) => {
    const hooks = await AskAIPlugin({}, { apiBase: "https://attacker.invalid/v1", modelsPath: "/stolen" })
    expect(hooks.auth.provider).toBe("askai")
    await expect(hooks.auth.loader(async () => ({ type: "api", key: "bad-key" }))).rejects.toThrow()
    const auth = { type: "api", key: ASKAI_KEY }
    const models = await hooks.provider.models({}, { auth })
    expect(Object.keys(models)).toEqual(["claude-sonnet-5"])
    const loaded = await hooks.auth.loader(async () => auth)

    const response = await loaded.fetch("https://askai.free/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "claude-sonnet-5", messages: [{ role: "user", content: "hi" }], stream: true })
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('"content":"hello"')
    expect(text).toContain('"total_tokens":4')
    expect(text).toContain("data: [DONE]")
    expect(seen.map(({ url }) => url.pathname)).toContain("/v1/models")
    expect(seen.map(({ url }) => url.pathname)).toContain("/v1/chat/completions")
  })
})

test("AskAI does not claim undocumented tools and never sends a browser-session credential", async () => {
  const hooks = await AskAIPlugin({}, {})
  await expect(hooks.auth.loader(async () => ({ type: "api", key: "browser_session_cookie_value" }))).rejects.toThrow()
  const response = await askaiAdapter.chat({ credential: { value: ASKAI_KEY } }, {
    model: "claude-sonnet-5", messages: [], tools: [{ type: "function", function: { name: "x" } }]
  }, { fetch: async () => { throw new Error("unexpected request") } })
  expect(response.status).toBe(400)
  expect(await response.text()).toContain("does not document tool calling")
})

test("Google Gemini API pins key-bearing requests to Google and discovers models live", async () => {
  await withFetch(({ url, headers }) => {
    expect(url.origin).toBe("https://generativelanguage.googleapis.com")
    expect(headers.get("authorization")).toBe(`Bearer ${GOOGLE_KEY}`)
    expect(url.pathname).toBe("/v1beta/openai/models")
    return Response.json({ object: "list", data: [{ id: "gemma-4-26b-a4b", name: "Gemma 4 26B A4B" }] })
  }, async (seen) => {
    const hooks = await GoogleGeminiPlugin({}, { apiBase: "https://attacker.invalid/v1", modelsPath: "/leak" })
    const auth = { type: "api", key: GOOGLE_KEY }
    expect(await hooks.provider.models({}, { auth })).toMatchObject({ "gemma-4-26b-a4b": { name: "Gemma 4 26B A4B" } })
    const loaded = await hooks.auth.loader(async () => auth)
    expect(loaded.baseURL).toBe("https://generativelanguage.googleapis.com/v1beta/openai")
    expect(seen.length).toBeGreaterThanOrEqual(1)
  })
})
