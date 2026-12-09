import { describe, expect, test } from "bun:test"
import { _internal, G4FFreePlugin, G4FGroqPlugin, G4FPlugin, OpenRouterPlugin, AskAIPlugin, AskAIApiPlugin, DuckAIPlugin } from "../index.mjs"
import { g4fFreeAdapter } from "../src/adapters/g4f-free.mjs"
import { g4fGroqAdapter } from "../src/adapters/g4f-groq.mjs"
import { g4fAdapter } from "../src/adapters/g4f.mjs"
import { openrouterAdapter } from "../src/adapters/openrouter.mjs"
import { duckaiAdapter } from "../src/adapters/duckai.mjs"
import { askaiApiAdapter } from "../src/adapters/askai-api.mjs"

const providers = [
  [G4FFreePlugin, g4fFreeAdapter],
  [G4FGroqPlugin, g4fGroqAdapter]
]

describe("v4 official adapters", () => {
  test("public G4F lanes are registered and expose fallbacks without credentials", async () => {
    for (const [plugin, adapter] of providers) {
      expect(adapter.authScheme).toBe("none")
      expect(adapter.credentialOf()).toEqual({ kind: "anonymous", value: "" })
      const hooks = await plugin({}, { autodetect: false })
      const config = { provider: {} }
      await hooks.config(config)
      expect(config.provider[adapter.id].models).toBeTruthy()
      const models = await hooks.provider.models({}, {})
      expect(Object.keys(models).length).toBeGreaterThan(0)
    }
  })

  test("public transport never adds Authorization", async () => {
    const original = globalThis.fetch
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(new Headers(init.headers))
      return Response.json({ object: "list", data: [{ id: "live-model", name: "Live Model" }] })
    }
    try {
      const hooks = await G4FFreePlugin({}, { autodetect: false })
      const models = await hooks.provider.models({}, {})
      expect(models["live-model"]).toBeDefined()
      expect(seen.at(-1).get("authorization")).toBeNull()
    } finally {
      globalThis.fetch = original
    }
  })

  test("G4F Members rejects short keys and signs valid keys", () => {
    expect(g4fAdapter.credentialOf({ type: "api", key: "short" })).toBeNull()
    expect(g4fAdapter.headers({}, "g4f-valid-key", {}).authorization).toBe("Bearer g4f-valid-key")
  })

  test("OpenRouter enforces its key prefix and maps multimodal models", () => {
    expect(openrouterAdapter.credentialOf({ type: "api", key: "not-openrouter" })).toBeNull()
    const key = `sk-or-${"x".repeat(24)}`
    expect(openrouterAdapter.credentialOf({ type: "api", key }).value).toBe(key)
    const mapped = openrouterAdapter.mapModels({ data: [{
      id: "google/gemma-test:free",
      name: "Gemma Test",
      context_length: 32768,
      top_provider: { max_completion_tokens: 4096 },
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["tools"],
      pricing: { prompt: "0", completion: "0" }
    }] })
    expect(mapped["google/gemma-test:free"]).toMatchObject({ attachment: true, tool_call: true, free: true })
  })

  test("AskAI is exported but fails closed instead of guessing its private protocol", async () => {
    const hooks = await AskAIPlugin({}, {})
    expect(hooks.auth.provider).toBe("askai")
    await expect(hooks.auth.loader(async () => undefined)).resolves.toBeTruthy()
    await expect(hooks.auth.action("unknown", async () => undefined)).resolves.toMatchObject({ ok: false })
  })

  test("AskAI API uses the documented base and disables unsupported streaming", async () => {
    const original = globalThis.fetch
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) })
      return Response.json({ choices: [{ message: { content: "ok" } }] })
    }
    try {
      const response = await askaiApiAdapter.chat(
        { credential: { value: "askai_pro_key_123" } },
        { model: "chatgpt-5", messages: [], stream: true },
        { fetch: async (url, init) => {
          seen.push({ url: String(url), body: JSON.parse(init.body) })
          return Response.json({ choices: [{ message: { content: "ok" } }] })
        } }
      )
      expect(response.status).toBe(200)
      const chatRequest = seen.at(-1)
      expect(chatRequest?.url).toBe("/chat/completions")
      expect(chatRequest?.body.stream).toBe(false)
    } finally {
      globalThis.fetch = original
    }
  })

  test("Duck.ai is anonymous and browser-only", async () => {
    expect(duckaiAdapter.credentialOf()).toEqual({ kind: "anonymous", value: "anonymous" })
    const hooks = await DuckAIPlugin({}, { autodetect: false })
    const models = await hooks.provider.models({}, {})
    expect(models).toEqual({})
    const loaded = await hooks.auth.loader(async () => undefined)
    const response = await loaded.fetch("https://duck.ai/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6-luna", messages: [] })
    })
    expect(response.status).toBe(501)
    expect(await response.text()).toContain("BROWSER_ONLY")
  })

  test("the no-auth mode is implemented in the shared header signer", () => {
    expect(_internal.signedHeaders({ headers: { authorization: "Bearer stale" } }, "", {
      authScheme: "none", userAgent: "test", clientTag: "test"
    }).get("authorization")).toBeNull()
  })
})
