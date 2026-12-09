import { test, expect } from "bun:test"
import * as plugins from "../opencode.mjs"
import { setup, pluginsOf, credentialOf, wrapFetch } from "../opencode2.mjs"
import { newProfileId } from "../src/browser/profiles.mjs"

const names = ["ArenaAuthPlugin", "AskAIPlugin", "DuckAIPlugin", "G4FPlugin", "GemmaPlugin", "InfinallAuthPlugin", "T3ChatPlugin"]
test("1.x surface contains exactly seven provider functions", () => {
  expect(Object.keys(plugins).sort()).toEqual(names)
  expect(pluginsOf(plugins)).toHaveLength(7)
  expect(Object.values(plugins).every((plugin) => typeof plugin === "function")).toBe(true)
})
test("each provider advertises valid OAuth host flow, no API/anonymous auth method", async () => {
  for (const plugin of Object.values(plugins)) {
    const hooks = await plugin({})
    try {
      expect(hooks.auth.methods).toHaveLength(2)
      expect(hooks.auth.methods.every((method) => method.type === "oauth" && typeof method.authorize === "function")).toBe(true)
      expect(hooks.auth.methods[0].type).toBe("oauth")
      expect(typeof hooks.auth.methods[0].authorize).toBe("function")
      expect(await hooks.provider.models({}, {})).toEqual({})
      const config = {}
      await hooks.config(config)
      expect(config.provider[hooks.auth.provider].models).toEqual({})
      expect(config.provider[hooks.auth.provider].options.maxRetries).toBe(0)
    } finally { await hooks.dispose() }
  }
})
test("2.x registers two methods per provider, routes requests locally, cleans up", async () => {
  const methods = [], providers = [], sdk = []
  const ctx = {
    integration: {
      transform: async (fn) => fn({ method: { update: (method) => methods.push(method) } }),
      connection: { active: async () => undefined }
    },
    provider: { transform: async (fn) => fn({ add: (provider) => providers.push(provider) }) },
    aisdk: { hook: async (_name, hook, options) => sdk.push({ hook, options }) }
  }
  const cleanup = await setup(ctx)
  try {
    expect(methods).toHaveLength(14)
    expect(providers).toHaveLength(7)
    expect(sdk).toHaveLength(7)
    expect(methods.every(({ method }) => method.type === "oauth")).toBe(true)
    expect(providers.every(({ models }) => models.length === 0)).toBe(true)
    expect(new Set(methods.map(({ integrationID }) => integrationID)).size).toBe(7)
  } finally { await cleanup() }
})
test("profile reference survives 2.x credential metadata", () => {
  const profile = newProfileId()
  const c = credentialOf("v1-0", { type: "success", access: profile, refresh: "browser:duckai", expires: 0 })
  expect(c.type).toBe("oauth")
  expect(c.metadata.v1).toEqual({ type: "oauth", access: profile, refresh: "browser:duckai", expires: 0 })
  expect(() => credentialOf("v1-0", { type: "failed" })).toThrow()
})
test("loader never falls back to network, even if incoming URL requests an API", async () => {
  const hooks = await plugins.DuckAIPlugin({})
  try {
    const loader = await hooks.auth.loader(async () => undefined)
    expect((await loader.fetch("https://api.evil.test/v1/chat/completions", { method: "POST", body: "{}" })).status).toBe(400)
    const response = await loader.fetch("https://multiverse-browser.invalid/v1/chat/completions", { method: "POST", body: "{}" })
    expect(response.status).toBe(401)
    expect((await response.json()).error.code).toBe("BROWSER_LOGIN_REQUIRED")
  } finally { await hooks.dispose() }
})
test("loader reads current account for every request, never captures the previous profile", async () => {
  let auth
  const hooks = await plugins.DuckAIPlugin({})
  try {
    const loader = await hooks.auth.loader(async () => auth)
    auth = { type: "oauth", access: newProfileId(), refresh: "browser:arena" }
    const response = await loader.fetch(new Request("https://multiverse-browser.invalid/v1/chat/completions", { method: "POST", body: "{}" }))
    expect(response.status).toBe(401)
  } finally { await hooks.dispose() }
})
test("2.x fetch wrapper delegates instead of issuing a second network request", async () => {
  let calls = 0
  const wrapped = wrapFetch(() => { throw new Error("network must not be used") }, "https://multiverse-browser.invalid/v1", async () => ({
    fetch: async () => { calls++; return Response.json({ local: true }) }
  }))
  expect(await (await wrapped("https://multiverse-browser.invalid/v1/chat/completions", { method: "POST", body: "{}" })).json()).toEqual({ local: true })
  expect(calls).toBe(1)
})
test("2.x SDK unauthenticated requests fail locally and have retry disabled", async () => {
  const sdk = []
  const ctx = {
    integration: {
      transform: async (fn) => fn({ method: { update() {} } }),
      connection: { active: async () => undefined }
    },
    provider: { transform: async (fn) => fn({ add() {} }) },
    aisdk: { hook: async (_name, hook) => sdk.push(hook) }
  }
  const cleanup = await setup(ctx)
  try {
    const options = { baseURL: "https://multiverse-browser.invalid/v1", fetch: () => { throw new Error("network fallback") } }
    await sdk[0]({ options })
    expect(options.maxRetries).toBe(0)
    const response = await options.fetch("https://multiverse-browser.invalid/v1/chat/completions", { method: "POST", body: "{}" })
    expect(response.status).toBe(401)
  } finally { await cleanup() }
})
test("host chat headers scope conversations by session, provider and agent", async () => {
  const hooks = await plugins.DuckAIPlugin({})
  try {
    const output = { headers: {} }
    await hooks["chat.headers"]({ model: { providerID: "duckai" }, sessionID: "session-one", agent: "planner" }, output)
    expect(output.headers["x-multiverse-conversation-id"]).toBe("session-one")
    expect(output.headers["x-multiverse-agent-scope"]).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(output)).not.toContain("planner")
    const unrelated = { headers: {} }
    await hooks["chat.headers"]({ model: { providerID: "arena" }, sessionID: "session-two" }, unrelated)
    expect(unrelated.headers).toEqual({})
  } finally { await hooks.dispose() }
})
