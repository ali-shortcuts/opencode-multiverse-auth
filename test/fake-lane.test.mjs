// test/fake-lane.test.mjs
//
// examples/fake-lane/server.mjs is a development aid: a stand-in for both
// lanes' wire shapes. That makes it a test target too — driving the real
// plugin against it exercises the whole turn loop without an account.
//
// It earned its keep immediately. Four defects were invisible until a
// request actually travelled this path:
//   1. `Retry-After` was dropped when an upstream 429 was rebuilt;
//   2. the Arena catalogue keyed models by UUID only, so the name the site
//      shows (`claude-opus-5-5`) failed with "not in the catalogue yet";
//   3. the fake's own Arena routes were missing the /nextjs-api/ prefix,
//      which is how the real adapter requests them;
//   4. a 200 containing no run_id was reported as a generic 502.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const PORT = 8891
const BASE = `http://127.0.0.1:${PORT}`
let child = null

const ready = async () => {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE}/__health`)
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error("fake lane did not start")
}

beforeAll(async () => {
  child = spawn("node", ["examples/fake-lane/server.mjs"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, PORT: String(PORT) },
    stdio: "ignore"
  })
  await ready()
})

afterAll(() => child?.kill())

const mode = (m) => fetch(`${BASE}/__mode?m=${m}`).then((r) => r.json())

describe("fake lane: Infinall", () => {
  test("a full turn streams an answer and records usage", async () => {
    await mode("healthy")
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const plugin = await InfinallAuthPlugin({}, { apiBase: `${BASE}/api/v1`, vault: false })
    const getAuth = async () => ({ type: "api", key: "refresh_token=fake" })
    const ctx = await plugin.auth.loader(getAuth)

    const res = await ctx.fetch(`${BASE}/api/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", stream: true, messages: [{ role: "user", content: "hello" }] })
    })
    const body = await res.text()

    expect(res.status).toBe(200)
    const answer = body
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => {
        try {
          return JSON.parse(l.slice(5)).choices?.[0]?.delta?.content ?? ""
        } catch {
          return ""
        }
      })
      .join("")
    expect(answer).toContain("fake lane answering")

    const usage = await plugin.auth.usage(getAuth)
    expect(usage.windows[0].name).toBe("Context window")
    expect(usage.windows[0].used).toBe(24)
  })

  test("an upstream 429 keeps its Retry-After", async () => {
    await mode("rate-limited")
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const plugin = await InfinallAuthPlugin({}, { apiBase: `${BASE}/api/v1`, vault: false })
    const ctx = await plugin.auth.loader(async () => ({ type: "api", key: "refresh_token=fake" }))

    const res = await ctx.fetch(`${BASE}/api/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] })
    })
    expect(res.status).toBe(429)
    // The site's own instruction, not a default: 1200s in the fake.
    expect(res.headers.get("retry-after")).toBe("1200")
  })

  test("a reply with no run_id is reported as an upstream failure", async () => {
    await mode("quota-200")
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const plugin = await InfinallAuthPlugin({}, { apiBase: `${BASE}/api/v1`, vault: false })
    const ctx = await plugin.auth.loader(async () => ({ type: "api", key: "refresh_token=fake" }))

    const res = await ctx.fetch(`${BASE}/api/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] })
    })
    // Not a success and not a hang: the caller is told nothing started.
    expect(res.status).toBe(502)
    expect((await res.text()).length).toBeGreaterThan(0)
  })
})

describe("fake lane: Arena", () => {
  test("a model named the way the site names it resolves from the catalogue", async () => {
    await mode("healthy")
    const { ArenaAuthPlugin } = await import("../index.mjs")
    const plugin = await ArenaAuthPlugin({}, {
      apiBase: BASE,
      vault: false,
      supabaseAnonKey: "k",
      allowMissingRecaptcha: true,
      provisionalUserId: "u"
    })
    const getAuth = async () => ({ type: "api", key: "arena-auth-prod-v1=fake" })

    // The catalogue is prefetched after sign-in; wait for it.
    await plugin.auth.loader(getAuth)
    await new Promise((r) => setTimeout(r, 600))

    const ctx = await plugin.auth.loader(getAuth)
    const res = await ctx.fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", stream: true, messages: [{ role: "user", content: "hi" }] })
    })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain("fake Arena lane answering")
  })
})

describe("fake lane: the server itself", () => {
  test("health reports the current mode", async () => {
    await mode("slow")
    const health = await (await fetch(`${BASE}/__health`)).json()
    expect(health.mode).toBe("slow")
    await mode("healthy")
  })

  test("an unknown route is a 404, not a hang", async () => {
    const res = await fetch(`${BASE}/nope`)
    expect(res.status).toBe(404)
  })
})
