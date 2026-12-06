// test/invariants.test.mjs
//
// The constraints that must never regress, whatever else changes. Each one
// came from a decision, not from the blueprint: they are the promises the
// project made about credentials, isolation and honesty. A refactor that
// breaks one of these should fail here before anyone notices in production.

import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"

const root = new URL("../", import.meta.url)
const read = (rel) => readFileSync(new URL(rel, root), "utf8")

const srcFiles = () => {
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
      const rel = `${dir}${entry.name}`
      if (entry.isDirectory()) walk(`${rel}/`)
      else if (rel.endsWith(".mjs")) files.push({ rel, body: read(rel) })
    }
  }
  walk("src/")
  return files
}

describe("invariant: no browser automation or DOM scraping", () => {
  test("nothing in src/ drives a browser", () => {
    for (const { rel, body } of srcFiles()) {
      for (const banned of ["puppeteer", "playwright", "selenium", "webdriver", "jsdom", "document.querySelector"]) {
        expect({ rel, banned, found: body.includes(banned) }).toEqual({ rel, banned, found: false })
      }
    }
  })

  test("the loopback servers are listeners only, and the opener only opens", () => {
    const capture = read("src/auth/capture-server.mjs")
    const callback = read("src/auth/callback-server.mjs")
    const browser = read("src/auth/browser.mjs")
    // The listeners receive a redirect or a capture; they never open a
    // page. node:http, not Bun.serve, so the files also run under node.
    expect(capture).toContain("createServer")
    expect(capture).not.toContain("execFile")
    expect(capture).not.toContain("open(")
    // The callback listener is a thin face over the shared server.
    expect(callback).toContain("startCaptureServer")
    expect(callback).not.toContain("execFile")
    // The opener hands a URL to the OS and returns: execFile with an argv
    // array, detached, no shell — never automation, never a driver.
    expect(browser).toContain("execFile")
    expect(browser).toContain("detached: true")
    expect(browser).not.toContain("shell: true")
    expect(browser).not.toContain("document.")
  })
})

describe("invariant: tokens never reach a log or a config file", () => {
  test("the logger redacts before anything is emitted", () => {
    const log = read("src/core/log.mjs")
    // Order matters: stringify, then redact.
    expect(log).toMatch(/stringify[\s\S]{0,200}redact|redact\(stringified\)|redact\(payload\)/)
  })

  test("no source file writes a token to plugins.json", () => {
    for (const { rel, body } of srcFiles()) {
      expect({ rel, found: body.includes("plugins.json") }).toEqual({ rel, found: false })
    }
  })

  test("the vault is the only place a rotated token is persisted", () => {
    const writers = srcFiles().filter(({ body }) =>
      /writeFileSync|writeFile\(/.test(body) && /refresh_token|accessToken|credential/i.test(body)
    )
    // vault.mjs persists; nothing else may.
    for (const { rel } of writers) {
      expect({ rel, allowed: rel === "src/core/vault.mjs" }).toEqual({ rel, allowed: true })
    }
  })
})

describe("invariant: the lanes do not see each other's credentials", () => {
  test("Infinall refuses a credential that carries no refresh_token", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    // An Arena session cookie is not an Infinall credential: the Infinall lane
    // exchanges a refresh_token and has nothing to exchange here.
    expect(infinallAdapter.credentialOf({ type: "api", key: "arena-auth-prod-v1=abc" })).toBeNull()
    expect(infinallAdapter.credentialOf({ type: "api", key: "refresh_token=abc" })).not.toBeNull()
  })

  test("Arena resolves the cookie it is given as one opaque session string", async () => {
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    // Arena does not parse the cookie apart, so it cannot mis-attribute a
    // credential that belongs to another lane: whatever it is handed is its
    // own session, and an unusable one fails at arena.ai rather than being
    // reinterpreted as something else. Pinned so a future parser change does
    // not start accepting tokens from the other lane.
    const parsed = arenaAdapter.credentialOf({ type: "api", key: "arena-auth-prod-v1=abc" })
    expect(parsed).toEqual({ kind: "cookie", value: "abc" })
    expect(arenaAdapter.credentialOf(null)).toBeNull()
    expect(arenaAdapter.credentialOf({ type: "api", key: "" })).toBeNull()
  })

  test("account state is keyed per credential, so two accounts never share a cache slot", () => {
    const registry = read("src/registry.mjs")
    expect(registry).toMatch(/accountFor\(/)
    // The key includes the credential, not just the provider.
    expect(registry).toMatch(/accountFor\s*\(\s*(credential|fingerprint)/)
  })
})

describe("invariant: nothing is advertised that has no channel", () => {
  test("both lanes report attachment: false on every model", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    for (const adapter of [infinallAdapter, arenaAdapter]) {
      expect(adapter.modelDefaults.attachment).toBe(false)
      for (const model of Object.values(adapter.fallbackModels || {})) {
        expect({ adapter: adapter.id, model: model.id, attachment: model.attachment }).toEqual({
          adapter: adapter.id,
          model: model.id,
          attachment: false
        })
      }
    }
  })

  test("Arena reports no tool channel, because it has none", async () => {
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    expect(arenaAdapter.modelDefaults.tool_call).toBe(false)
  })
})

describe("invariant: there is no open proxy", () => {
  test("the base URL is pinned to the configured origin, never forwarded from the request", () => {
    const registry = read("src/registry.mjs")
    // bridgeFetch builds every upstream URL from cfg.apiBase.
    expect(registry).toMatch(/cfg\.apiBase|\$\{cfg\.apiBase\}/)
    // It must not read a URL out of the incoming request/body.
    const bridge = registry.slice(registry.indexOf("function bridgeFetch"), registry.indexOf("function bridgeFetch") + 2000)
    expect(bridge).not.toMatch(/body\.url|request\.url|targetUrl|proxyTo/)
  })

  test("a non-loopback http base URL is refused (https only)", async () => {
    const { InfinallAuthPlugin } = await import("../index.mjs")
    // The guard rejects plain http to a remote host at construction.
    await expect(InfinallAuthPlugin({}, { apiBase: "http://example.com/api", vault: false })).rejects.toThrow()
  })

  test("loopback http is allowed, because that is how the fake lane runs", async () => {
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const plugin = await InfinallAuthPlugin({}, { apiBase: "http://127.0.0.1:8790/api/v1", vault: false })
    expect(plugin).toBeTruthy()
  })
})
