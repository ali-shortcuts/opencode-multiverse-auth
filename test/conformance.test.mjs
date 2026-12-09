import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { ArenaAuthPlugin, _internal } from "../index.mjs"
import { startFakeProvider } from "./harness/fake-provider.mjs"
import { officialAdapter } from "./harness/official-adapter.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const Official = _internal.defineProvider(officialAdapter)

function countByPath(requests, method, path) {
  return requests.filter((r) => r.method === method && r.path === path).length
}

describe("conformance: hostile fake provider", () => {
  test("matrix 1: healthy — models list, chat answer, usage windows", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const auth = { type: "api", key: "official_matrix_000001" }

      const models = await hooks.provider.models({}, { auth })
      expect(models["test-fast"].limit.context).toBe(128000)
      expect(models["test-deep"].reasoning).toBe(true)

      const usage = await hooks.auth.usage(async () => auth)
      expect(usage.plan).toBe("Test Pro")
      expect(usage.windows[0].used).toBe(42)

      const loaded = await hooks.auth.loader(async () => auth)
      const res = await loaded.fetch(`${h.url}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test-fast", messages: [] })
      })
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.choices[0].message.content).toBe("ok")
    } finally {
      h.stop()
    }
  })

  test("matrix 2: stream body passes through without buffering", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000002"
      }))

      const res = await loaded.fetch(`${h.url}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test-fast", stream: true })
      })

      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/event-stream")

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let joined = ""
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        joined += decoder.decode(value)
      }
      expect(joined).toContain("Hello")
      expect(joined).toContain("harness")
      expect(joined).toContain("[DONE]")
    } finally {
      h.stop()
    }
  })

  test("matrix 3: 429 with Retry-After reaches magpie untouched", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("rate-limited")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000003"
      }))

      const res = await loaded.fetch(`${h.url}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      })

      expect(res.status).toBe(429)
      expect(res.headers.get("retry-after")).toBe("300")
      expect(countByPath(h.requests(), "POST", "/v1/chat/completions")).toBe(1)
    } finally {
      h.stop()
    }
  })

  test("matrix 4: 401 reaches magpie untouched, no internal retry", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("unauthorised")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000004"
      }))

      const res = await loaded.fetch(`${h.url}/chat/completions`, {
        method: "POST", body: "{}"
      })

      expect(res.status).toBe(401)
      expect(countByPath(h.requests(), "POST", "/v1/chat/completions")).toBe(1)
    } finally {
      h.stop()
    }
  })

  test("matrix 5: 502 reaches magpie untouched (busy, not retried)", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("down")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000005"
      }))

      const res = await loaded.fetch(`${h.url}/chat/completions`, {
        method: "POST", body: "{}"
      })

      expect(res.status).toBe(502)
      expect(countByPath(h.requests(), "POST", "/v1/chat/completions")).toBe(1)
    } finally {
      h.stop()
    }
  })

  test("matrix 6: HTML answer gives a clear error instead of an opaque 502", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("html")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000006"
      }))

      let message = null
      try {
        await loaded.fetch(`${h.url}/chat/completions`, { method: "POST", body: "{}" })
      } catch (error) {
        message = error?.message
      }

      expect(message).toMatch(/web page/)
      expect(message).toContain("/v1")
    } finally {
      h.stop()
    }
  })

  test("matrix 7: garbage JSON never throws and keeps the fallback list", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("garbage")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const auth = { type: "api", key: "official_matrix_000007" }

      const usage = await hooks.auth.usage(async () => auth)
      expect(usage.windows).toEqual([])

      const models = await hooks.provider.models(
        { models: officialAdapter.fallbackModels },
        { auth }
      )
      expect(models["fable-5.2"]).toBeDefined()
    } finally {
      h.stop()
    }
  })

  test("matrix 8: cross-origin redirect is rejected, token never follows it", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("redirect")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000008"
      }))

      let rejected = false
      try {
        await loaded.fetch(`${h.url}/chat/completions`, { method: "POST", body: "{}" })
      } catch {
        rejected = true
      }

      expect(rejected).toBe(true)
      expect(countByPath(h.requests(), "POST", "/v1/chat/completions")).toBe(1)
    } finally {
      h.stop()
    }
  })

  test("matrix 9: timeout fires on time and throws a clean error", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("slow")
      const hooks = await Official({}, {
        apiBase: h.url,
        timeoutMs: 800,
        metaTimeoutMs: 300,
        maxRetries: 0
      })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000009"
      }))

      let error = null
      const started = Date.now()
      try {
        await loaded.fetch(`${h.url}/chat/completions`, { method: "POST", body: "{}" })
      } catch (e) {
        error = e
      }

      expect(error).toBeTruthy()
      expect(Date.now() - started).toBeLessThan(4000)
      expect(String(error?.message || "")).toMatch(/timed out|abort/i)
    } finally {
      h.stop()
    }
  })

  test("matrix 10: empty model list keeps the fallback, never goes blank", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("empty-models")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })

      const models = await hooks.provider.models(
        { models: officialAdapter.fallbackModels },
        { auth: { type: "api", key: "official_matrix_000010" } }
      )
      expect(models["fable-5.2"]).toBeDefined()
      expect(Object.keys(models).length).toBeGreaterThan(0)
    } finally {
      h.stop()
    }
  })

  test("matrix 11: two accounts run side by side without token leaks", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const a = await hooks.auth.loader(async () => ({ type: "api", key: "official_acct_a_111111" }))
      const b = await hooks.auth.loader(async () => ({ type: "api", key: "official_acct_b_222222" }))

      expect(a.fetch).not.toBe(b.fetch)

      await a.fetch(`${h.url}/chat/completions`, { method: "POST", body: "{}" })
      await b.fetch(`${h.url}/chat/completions`, { method: "POST", body: "{}" })

      const auths = new Set(
        h.requests()
          .filter((r) => r.path === "/v1/chat/completions")
          .map((r) => r.auth)
      )
      expect(auths).toEqual(
        new Set(["Bearer official_acct_a_111111", "Bearer official_acct_b_222222"])
      )
    } finally {
      h.stop()
    }
  })

  test("matrix 12: 50 concurrent metadata calls produce exactly one fetch", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      const hooks = await Official({}, { apiBase: h.url, modelsTtlMs: 60_000 })
      const auth = { type: "api", key: "official_matrix_000012" }

      const results = await Promise.all(
        Array.from({ length: 50 }, () => hooks.provider.models({}, { auth }))
      )

      expect(results.every((m) => m["test-fast"])).toBe(true)
      expect(countByPath(h.requests(), "GET", "/v1/models")).toBe(1)
    } finally {
      h.stop()
    }
  })

  test("matrix 13: connection cut mid-stream ends cleanly, never crashes the host", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      h.setMode("cut-stream")
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "official_matrix_000013"
      }))

      let outcome = null
      const started = Date.now()
      try {
        const res = await loaded.fetch(`${h.url}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stream: true })
        })
        const reader = res.body.getReader()
        for (;;) {
          const { done } = await reader.read()
          if (done) {
            outcome = "done"
            break
          }
        }
      } catch {
        outcome = "error"
      }

      expect(["error", "done"]).toContain(outcome)
      expect(Date.now() - started).toBeLessThan(3000)
    } finally {
      h.stop()
    }
  })

  test("matrix 14: tokens never appear in log lines", () => {
    const logger = _internal.makeLogger("matrix", true)

    const lines = []
    const original = console.error
    console.error = (...parts) => lines.push(parts.map(String).join(" "))
    try {
      logger.debug(
        `session cookie base64-VerySecretSessionPart123456 rejected`
      )
      logger.warn(`refresh_token=Sup3rSecretRefreshValue rotated`)
      logger.warn(`auth failed for eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.sig9x`)
    } finally {
      console.error = original
    }

    const joined = lines.join("\n")
    expect(joined).not.toContain("VerySecretSessionPart")
    expect(joined).not.toContain("Sup3rSecretRefreshValue")
    expect(joined).not.toContain("eyJmb28iOiJiYXIifQ")
    expect(joined).toContain("redacted")
  })

  test("matrix 16: attachments are never claimed without an upload path", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")

    // Neither lane uploads anything: infinall posts multipart text fields
    // only, arena sends experimental_attachments as an empty array. Claiming
    // attachment: true made hosts offer a control that silently lost data.
    for (const adapter of [infinallAdapter, arenaAdapter]) {
      expect(adapter.modelDefaults.attachment).toBe(false)
      for (const [id, model] of Object.entries(adapter.fallbackModels)) {
        expect({ id, attachment: model.attachment }).toEqual({ id, attachment: false })
      }
    }
  })

  test("matrix 17: dropped attachment parts are counted, not ignored", async () => {
    const { countNonTextParts } = await import("../src/adapters/infinall.mjs")

    const messages = [
      { role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: "data:x" } }] }
    ]
    expect(countNonTextParts(messages)).toBe(1)
    expect(countNonTextParts([{ role: "user", content: "plain" }])).toBe(0)
    expect(countNonTextParts([{ role: "user", content: [{ type: "file", file: {} }, { type: "image_url" }] }])).toBe(2)
    expect(countNonTextParts(undefined)).toBe(0)
  })

  test("matrix 15: exports nothing magpie would mistake for a plugin", async () => {
    const module = await import("../index.mjs")
    for (const [name, value] of Object.entries(module)) {
      if (typeof value === "function") {
        expect([
          "InfinallAuthPlugin", "ArenaAuthPlugin", "ArenaApiPlugin",
          "G4FFreePlugin", "G4FGroqPlugin", "G4FPlugin", "OpenRouterPlugin", "AskAIPlugin", "AskAIApiPlugin", "DuckAIPlugin", "GemmaOpenRouterPlugin", "T3ChatPlugin"
        ]).toContain(name)
      }
    }
    expect(typeof module._internal).toBe("object")
    expect(typeof module._internal).not.toBe("function")
  })
})

describe("conformance: autodetect, supervisor and packaging", () => {
  test("probe discovers apiBase and models path when config lacks /v1", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      const root = h.url.replace(/\/v1$/, "")
      const hooks = await Official({}, { apiBase: root, modelsTtlMs: 60_000 })
      const auth = { type: "api", key: "official_probe_12345678" }

      await hooks.auth.loader(async () => auth)

      let models = {}
      for (let i = 0; i < 40 && !models["test-fast"]; i += 1) {
        await sleep(50)
        models = await hooks.provider.models({}, { auth })
      }

      expect(models["test-fast"]).toBeDefined()
      expect(models["test-deep"].reasoning).toBe(true)
    } finally {
      h.stop()
    }
  })

  test("providerId option overrides the registered provider id", async () => {
    const hooks = await ArenaAuthPlugin({}, { providerId: "arena-alt" })
    const config = {}
    await hooks.config(config)

    expect(config.provider["arena-alt"].name).toBe("Arena")
    expect(hooks.auth.provider).toBe("arena-alt")
  })

  test("supervisor diagnose reports every check without throwing", async () => {
    const h = startFakeProvider({ port: 0 })
    try {
      const hooks = await Official({}, { apiBase: h.url, maxRetries: 0 })
      const result = await hooks.auth.action(
        "diagnose",
        async () => ({ type: "api", key: "official_diag_123456789" })
      )

      expect(result.ok).toBe(true)
      expect(result.message).toContain("checks passed")
      expect(result.checks.some((c) => c.name === "models endpoint answered")).toBe(true)
    } finally {
      h.stop()
    }
  })

  test("arena diagnose carries the privacy notice", async () => {
    const hooks = await ArenaAuthPlugin({}, {})
    const result = await hooks.auth.action(
      "diagnose",
      async () => ({ type: "api", key: "base64-eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig" })
    )

    expect(result.message).toContain("disclosed")
    expect(result.message).toContain("never send private code")
  })

  test("package stays dependency-free", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8")
    )
    expect(pkg.dependencies).toBeUndefined()
    expect(pkg.optionalDependencies).toBeUndefined()
    expect(pkg.peerDependencies).toBeUndefined()
  })
})
