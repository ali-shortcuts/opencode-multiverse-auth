// test/opencode2.test.mjs
//
// The package ships two faces: opencode.mjs for OpenCode 1.x / magpie (plugin
// functions and nothing else) and opencode2.mjs for OpenCode 2.x (a default
// {id, setup}). Before opencode2.mjs existed, `exports["."]` pointed at
// index.mjs, 2.x found no default export and registered nothing at all.
//
// The reference package (httpdone/magpie-aws-quick) documents the same split
// in opencode.mjs/opencode2.mjs and the same 2.x contract, so these tests pin
// the contract we depend on.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

// A 2.x context recording what the package asks of it. Only the surface
// opencode2.mjs touches is modelled.
function mockCtx({ credential = { type: "key", key: "refresh_token=test" } } = {}) {
  const seen = { integrations: [], methods: [], providers: [], hooks: [], reloads: 0 }
  const ctx = {
    location: { directory: "/tmp" },
    integration: {
      transform: async (fn) => {
        fn({
          update: (id) => seen.integrations.push(id),
          method: {
            update: ({ integrationID, method }) =>
              seen.methods.push({ integrationID, type: method?.type, label: method?.label })
          }
        })
      },
      connection: { active: async () => credential }
    },
    provider: {
      transform: async (fn) => {
        fn({
          add: ({ info, models }) =>
            seen.providers.push({ id: info.id, package: info.package, models: models.length })
        })
      },
      reload: async () => {
        seen.reloads++
      }
    },
    model: { reload: async () => {} },
    aisdk: {
      hook: async (name, fn, opts) => {
        seen.hooks.push({ name, providerID: opts?.providerID })
        seen.sdkHook = fn
      }
    },
    event: { subscribe: async function* () {} }
  }
  return { ctx, seen }
}

describe("opencode 1.x / magpie surface", () => {
  test("opencode.mjs exports provider plugins and nothing else", async () => {
    const mod = await import("../opencode.mjs")
    expect(Object.keys(mod).sort()).toEqual([
      "ArenaApiPlugin", "ArenaAuthPlugin", "AskAIPlugin", "DuckAIPlugin", "G4FFreePlugin",
      "G4FGroqPlugin", "G4FPlugin", "GoogleGeminiPlugin", "InfinallAuthPlugin", "OpenRouterPlugin"
    ])
    for (const value of Object.values(mod)) expect(typeof value).toBe("function")
  })

  test("_internal never reaches the 1.x surface", async () => {
    const surface = await import("../opencode.mjs")
    expect(Object.keys(surface)).not.toContain("_internal")
  })

  test("index.mjs still carries _internal for tests and tooling", async () => {
    const internal = await import("../index.mjs")
    expect(typeof internal._internal).toBe("object")
    expect(typeof internal._internal).not.toBe("function")
  })

  test("package.json points 1.x at opencode.mjs and 2.x at opencode2.mjs", () => {
    expect(pkg.main).toBe("./opencode.mjs")
    expect(pkg.exports["."]).toBe("./opencode2.mjs")
    expect(pkg.exports["./index.mjs"]).toBe("./index.mjs")
  })
})

describe("opencode 2.x surface", () => {
  test("default export is {id, setup} as 2.x requires", async () => {
    const mod = await import("../opencode2.mjs")
    expect(typeof mod.default).toBe("object")
    expect(typeof mod.default.id).toBe("string")
    expect(mod.default.id.length).toBeGreaterThan(0)
    expect(typeof mod.default.setup).toBe("function")
  })

  test("pluginsOf finds all lane plugins and skips _internal", async () => {
    const index = await import("../index.mjs")
    const { pluginsOf } = await import("../opencode2.mjs")
    const found = pluginsOf(index)
    expect(found.length).toBe(10)
    for (const fn of found) expect(typeof fn).toBe("function")
    expect(found).not.toContain(index._internal)
  })

  test("setup registers a sign-in method and a provider for each lane", async () => {
    const { setup } = await import("../opencode2.mjs")
    const { ctx, seen } = mockCtx()
    const stop = await setup(ctx)

    // A provider may be added more than once (the initial registration, then
    // the account's own list when it settles); 2.x replaces by id.
    const ids = [...new Set(seen.providers.map((p) => p.id))].sort()
    expect(ids).toEqual(["arena", "arena-api", "askai", "duckai", "g4f", "g4f-free", "g4f-groq", "google-gemini", "infinall", "openrouter"])
    // The web lanes offer browser/paste methods; the official API is key-only.
    const byLane = {}
    for (const m of seen.methods) (byLane[m.integrationID] ??= []).push(m.type)
    expect(Object.keys(byLane).sort()).toEqual(["arena", "arena-api", "askai", "g4f", "google-gemini", "infinall", "openrouter"])
    expect(byLane["arena-api"]).toEqual(["key"])
    expect(byLane.askai).toEqual(["key"])
    expect(byLane["google-gemini"]).toEqual(["key"])
    for (const lane of ["arena", "infinall"]) {
      expect(byLane[lane].sort()).toEqual(["key", "oauth"])
    }
    expect(typeof stop).toBe("function")
    stop()
  })

  test("setup survives a plugin that throws", async () => {
    const { setup } = await import("../opencode2.mjs")
    const { ctx } = mockCtx()
    const broken = {
      InfinallAuthPlugin: () => {
        throw new Error("boom")
      },
      ArenaAuthPlugin: async () => ({ config: () => {}, auth: { provider: "arena", methods: [] } })
    }
    // One lane failing must not take the other down, and setup() must not throw.
    const stop = await setup(ctx, broken)
    expect(typeof stop).toBe("function")
  })

  test("the sdk hook swaps the placeholder key and routes through the loader", async () => {
    const { setup } = await import("../opencode2.mjs")
    const { ctx, seen } = mockCtx()
    ctx.integration.connection.active = async (id) => id === "infinall"
      ? { type: "key", key: "refresh_token=test" }
      : undefined
    const calls = []
    const original = globalThis.fetch
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return new Response("{}", { status: 200 })
    }
    try {
      await setup(ctx)

      const lane = seen.hooks.find((h) => h.providerID === "infinall")
      expect(lane).toBeTruthy()
      const opts = { apiKey: "SDK-KEY", baseURL: "https://example.invalid/v1" }
      await seen.sdkHook({ options: opts })
      expect(opts.apiKey).toBe("opencode2-v1-key")
      expect(typeof opts.fetch).toBe("function")
      await opts.fetch(`${opts.baseURL}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.apiKey}` },
        body: "{}"
      })
    } finally {
      globalThis.fetch = original
    }
    // The lane's own base URL replaced the configured one.
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.some((url) => new URL(url).hostname === "api.infinall.ai")).toBe(true)
  })

  test("a delayed catalogue from the previous credential cannot replace the active one", async () => {
    const { setup } = await import("../opencode2.mjs")
    const { ctx } = mockCtx()
    let credential = "old-fixture"
    let startedOld
    const oldStarted = new Promise((resolve) => { startedOld = resolve })
    let finishOld
    const oldList = new Promise((resolve) => { finishOld = resolve })
    let switchAccount
    const switchSignal = new Promise((resolve) => { switchAccount = resolve })
    let newPublished
    const published = new Promise((resolve) => { newPublished = resolve })
    const ids = []
    ctx.integration.connection.active = async () => ({ type: "key", key: credential })
    ctx.event.subscribe = async function* () {
      await switchSignal
      yield { type: "credential.switched", data: { integrationID: "fixture" } }
    }
    ctx.provider.transform = async (fn) => fn({ add: ({ models }) => {
      ids.push(...models.map((entry) => entry.id))
      if (ids.includes("new-model")) newPublished()
    } })
    const stop = await setup(ctx, {
      InfinallAuthPlugin: async () => ({
        auth: { provider: "fixture" },
        provider: {
          async models(_, { auth }) {
            if (auth.key === "new-fixture") return { "new-model": { id: "new-model" } }
            startedOld()
            return oldList
          }
        }
      })
    })
    try {
      await oldStarted
      credential = "new-fixture"
      switchAccount()
      await published
      finishOld({ "old-model": { id: "old-model" } })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ids).toEqual(["new-model"])
    } finally {
      stop()
    }
  })

  test("the sdk hook is idempotent for one options object", async () => {
    const { setup } = await import("../opencode2.mjs")
    const { ctx, seen } = mockCtx()
    await setup(ctx)
    const opts = { apiKey: "SDK-KEY", baseURL: "https://example.invalid/v1" }
    await seen.sdkHook({ options: opts })
    const afterFirst = opts.fetch
    await seen.sdkHook({ options: opts })
    expect(opts.fetch).toBe(afterFirst)
  })
})

describe("opencode2 credential conversion", () => {
  test("an api result becomes an oauth credential carrying the v1 auth", async () => {
    const { credentialOf } = await import("../opencode2.mjs")
    const cred = credentialOf("v1-0", { type: "success", key: "refresh_token=abc" })
    expect(cred.type).toBe("oauth")
    expect(cred.access).toBe("refresh_token=abc")
    expect(cred.metadata.v1.type).toBe("api")
    expect(cred.metadata.v1.key).toBe("refresh_token=abc")
  })

  test("an oauth result keeps access, refresh and expiry", async () => {
    const { credentialOf } = await import("../opencode2.mjs")
    const cred = credentialOf("v1-0", {
      type: "success",
      access: "at",
      refresh: "rt",
      expires: 1790000000000
    })
    expect(cred.access).toBe("at")
    expect(cred.refresh).toBe("rt")
    expect(cred.expires).toBe(1790000000000)
    expect(cred.metadata.v1.type).toBe("oauth")
  })

  test("a failed sign-in throws with the plugin's message", async () => {
    const { credentialOf } = await import("../opencode2.mjs")
    expect(() => credentialOf("v1-0", { type: "failed", error: "bad cookie" })).toThrow("bad cookie")
  })
})
