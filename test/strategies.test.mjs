// test/strategies.test.mjs
//
// Every strategy against injected, deterministic transports: no real
// browser, no real network, no real credentials. The browser strategies
// are driven by fakes that behave like the real loopback server and the
// real system browser, so the flow is exercised end to end without
// either.

import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"

import { createManualPasteStrategy } from "../src/auth/strategies/manual-paste.mjs"
import { createEnvFileStrategy } from "../src/auth/strategies/env-file.mjs"
import { createBrowserCaptureStrategy } from "../src/auth/strategies/browser-capture.mjs"
import { createBrowserOAuthStrategy } from "../src/auth/strategies/browser-oauth.mjs"

const CANARY_REFRESH = "canary-refresh-token-value"
const CANARY_JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "canary", exp: 9999999999 })).toString("base64url")}.canary-signature`

describe("strategy: manual-paste", () => {
  test("returns the pasted value", async () => {
    const strategy = createManualPasteStrategy()
    expect(strategy.isSupported({ id: "infinall" }, {})).toBe(true)
    expect(await strategy.begin({ input: CANARY_REFRESH })).toBe(CANARY_REFRESH)
  })

  test("reports needsInput when nothing was pasted", async () => {
    const strategy = createManualPasteStrategy()
    expect(await strategy.begin({})).toEqual({ needsInput: true })
    expect(await strategy.begin({ input: "   " })).toEqual({ needsInput: true })
  })

  test("onCapture is a no-op and cancel is safe", () => {
    const strategy = createManualPasteStrategy()
    expect(strategy.onCapture({})).toBeNull()
    expect(() => strategy.cancel()).not.toThrow()
  })
})

describe("strategy: env-file", () => {
  test("reads the credential from the environment variable", async () => {
    const strategy = createEnvFileStrategy({ MAGPIE_MULTIVERSE_INFINALL_CREDENTIAL: CANARY_REFRESH })
    expect(strategy.isSupported("infinall", {})).toBe(true)
    expect(await strategy.begin({ provider: { id: "infinall" } })).toBe(CANARY_REFRESH)
  })

  test("skips cleanly when nothing is configured", async () => {
    const strategy = createEnvFileStrategy({})
    expect(strategy.isSupported("infinall", {})).toBe(false)
    expect(strategy.isSupported("arena", {})).toBe(false)
  })

  test("reads the credential from a file", async () => {
    const file = `/tmp/oma-env-file-${process.pid}.txt`
    await Bun.write(file, `  ${CANARY_REFRESH}\n`)
    const strategy = createEnvFileStrategy({ MAGPIE_MULTIVERSE_ARENA_CREDENTIAL_FILE: file })
    expect(strategy.isSupported("arena", {})).toBe(true)
    expect(await strategy.begin({ provider: { id: "arena" } })).toBe(CANARY_REFRESH)
    const { rmSync } = await import("node:fs")
    rmSync(file, { force: true })
  })

  test("a missing file is a safe failure, not a crash", async () => {
    const strategy = createEnvFileStrategy({
      MAGPIE_MULTIVERSE_INFINALL_CREDENTIAL_FILE: "/tmp/oma-does-not-exist-xyz.txt"
    })
    expect(strategy.isSupported("infinall", {})).toBe(true)
    try {
      await strategy.begin({ provider: { id: "infinall" } })
      expect.unreachable()
    } catch (error) {
      expect(error.code).toBe("ENV_FILE_UNREADABLE")
      expect(String(error.message)).toContain("/tmp/oma-does-not-exist-xyz.txt")
      expect(String(error.message)).not.toContain(CANARY_REFRESH)
    }
  })
})

describe("strategy: browser-capture", () => {
  // A fake loopback server: records the handler, lets the test deliver a
  // capture, and resolves its result the way the real server does.
  function fakeServer() {
    let onCapture = null
    let resultResolve = null
    const result = new Promise((resolve) => {
      resultResolve = resolve
    })
    let closed = false
    return {
      startCaptureServer: async ({ onCapture: handler, helper }) => {
        onCapture = handler
        return {
          helperUrl: "http://127.0.0.1:1/helper",
          captureUrl: "http://127.0.0.1:1/capture",
          port: 1,
          result,
          close: () => {
            closed = true
            resultResolve({ ok: false, reason: "closed" })
          }
        }
      },
      emitCapture(payload) {
        return onCapture(payload)
      },
      finishTimeout() {
        resultResolve({ ok: false, reason: "timeout" })
      },
      wasClosed: () => closed
    }
  }

  const provider = {
    id: "infinall",
    auth: {
      loginUrl: "https://app.infinall.ai/auth/login",
      tokenMintUrl: "https://api.infinall.ai/api/v1/auth/refresh",
      tokenMintPath: "/auth/refresh",
      tokenPath: "data.accessToken"
    }
  }

  test("isSupported only when the adapter declares a mint endpoint", () => {
    const strategy = createBrowserCaptureStrategy()
    expect(strategy.isSupported(provider)).toBe(true)
    expect(strategy.isSupported({ id: "arena", auth: { loginUrl: "https://arena.ai/" } })).toBe(false)
    expect(strategy.isSupported({ id: "arena", auth: {} })).toBe(false)
  })

  test("a capture resolves with the credential and the server is closed", async () => {
    const fake = fakeServer()
    const opened = []
    const strategy = createBrowserCaptureStrategy({
      openBrowser: async (url) => opened.push(url),
      startCaptureServer: fake.startCaptureServer
    })
    const attempt = strategy.begin({ provider })
    // begin() is async: give it a tick to start the server and open the
    // browser before asserting on what it did.
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The browser opens the helper page; the bookmarklet then posts.
    expect(opened).toEqual(["http://127.0.0.1:1/helper"])
    fake.emitCapture({ kind: "access", value: CANARY_JWT })
    const result = await attempt
    expect(result).toEqual({ kind: "access", value: CANARY_JWT })
    expect(fake.wasClosed()).toBe(true)
  })

  test("onReady reports the helper URL and openBrowser: false skips opening it", async () => {
    const fake = fakeServer()
    const opened = []
    const strategy = createBrowserCaptureStrategy({
      openBrowser: async (url) => opened.push(url),
      startCaptureServer: fake.startCaptureServer
    })
    const seen = []
    const attempt = strategy.begin({ provider, openBrowser: false, onReady: (info) => seen.push(info) })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(opened).toEqual([])
    expect(seen).toEqual([
      { helperUrl: "http://127.0.0.1:1/helper", loginUrl: "https://app.infinall.ai/auth/login", captureUrl: "http://127.0.0.1:1/capture" }
    ])
    fake.emitCapture({ kind: "access", value: CANARY_JWT })
    await expect(attempt).resolves.toEqual({ kind: "access", value: CANARY_JWT })
  })

  test("a timeout rejects with TIMEOUT and closes the server", async () => {
    const fake = fakeServer()
    const strategy = createBrowserCaptureStrategy({
      openBrowser: async () => {},
      startCaptureServer: fake.startCaptureServer
    })
    const attempt = strategy.begin({ provider })
    fake.finishTimeout()
    try {
      await attempt
      expect.unreachable()
    } catch (error) {
      expect(error.code).toBe("TIMEOUT")
      expect(String(error.message)).toContain("timed out")
    }
    expect(fake.wasClosed()).toBe(true)
  })

  test("cancel rejects with CANCELLED", async () => {
    const fake = fakeServer()
    const strategy = createBrowserCaptureStrategy({
      openBrowser: async () => {},
      startCaptureServer: fake.startCaptureServer
    })
    const attempt = strategy.begin({ provider })
    strategy.cancel()
    try {
      await attempt
      expect.unreachable()
    } catch (error) {
      expect(error.code).toBe("CANCELLED")
    }
  })

  test("a malformed capture is rejected, never returned", async () => {
    const strategy = createBrowserCaptureStrategy()
    expect(() => strategy.onCapture({ kind: "access", value: "" })).toThrow()
    expect(() => strategy.onCapture({ kind: "nope", value: CANARY_JWT })).toThrow()
    expect(() => strategy.onCapture({})).toThrow()
  })
})

describe("strategy: browser-oauth (fake OAuth server)", () => {
  // A fake provider: /authorize redirects to the loopback callback with a
  // code, /token exchanges it. The test's fake browser follows the
  // redirect, so the whole flow runs without a real browser.
  async function fakeOAuthServer() {
    const server = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1")
      if (url.pathname === "/authorize") {
        const redirect = new URL(url.searchParams.get("redirect_uri") || "")
        redirect.searchParams.set("code", "fake-code")
        redirect.searchParams.set("state", url.searchParams.get("state") || "")
        res.writeHead(302, { location: redirect.toString() })
        res.end()
        return
      }
      if (url.pathname === "/token" && req.method === "POST") {
        let body = ""
        req.on("data", (chunk) => (body += chunk))
        req.on("end", () => {
          const params = new URLSearchParams(body)
          if (params.get("code") !== "fake-code" || !params.get("code_verifier")) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "invalid_grant" }))
            return
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              access_token: CANARY_JWT,
              refresh_token: CANARY_REFRESH,
              expires_in: 3600,
              token_type: "Bearer"
            })
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = server.address().port
    return {
      base: `http://127.0.0.1:${port}`,
      close: () => new Promise((resolve) => server.close(resolve))
    }
  }

  test("isSupported only when the adapter declares authorize + token URLs", () => {
    const strategy = createBrowserOAuthStrategy()
    expect(strategy.isSupported({ auth: { authorizeUrl: "https://example.test/authorize", tokenUrl: "https://example.test/token" } })).toBe(true)
    expect(strategy.isSupported({ auth: { authorizeUrl: "https://example.test/authorize" } })).toBe(false)
    expect(strategy.isSupported({ auth: {} })).toBe(false)
  })

  test("the full flow: authorize redirect, code exchange, token response", async () => {
    const oauth = await fakeOAuthServer()
    try {
      const provider = {
        id: "fake-oauth",
        auth: {
          authorizeUrl: `${oauth.base}/authorize`,
          tokenUrl: `${oauth.base}/token`,
          loginUrl: `${oauth.base}/authorize`
        }
      }
      const opened = []
      const strategy = createBrowserOAuthStrategy({
        // The fake browser follows the redirect into the loopback callback.
        openBrowser: async (url) => {
          opened.push(url)
          await fetch(url, { redirect: "follow" })
        }
      })
      const result = await strategy.begin({ provider })
      expect(result.access_token).toBe(CANARY_JWT)
      expect(result.refresh_token).toBe(CANARY_REFRESH)
      expect(result.expires_in).toBe(3600)
      // The authorize URL carries PKCE (S256) and a state.
      const url = new URL(opened[0])
      expect(url.searchParams.get("code_challenge_method")).toBe("S256")
      expect(url.searchParams.get("code_challenge")).toBeTruthy()
      expect(url.searchParams.get("state")).toBeTruthy()
      expect(url.searchParams.get("response_type")).toBe("code")
      expect(opened[0]).not.toContain("code_verifier")
    } finally {
      await oauth.close()
    }
  })

  test("a token exchange that returns no token fails safely", async () => {
    const oauth = await fakeOAuthServer()
    try {
      const provider = {
        id: "fake-oauth",
        auth: {
          authorizeUrl: `${oauth.base}/authorize`,
          tokenUrl: `${oauth.base}/token`,
          loginUrl: `${oauth.base}/authorize`
        }
      }
      const strategy = createBrowserOAuthStrategy({
        openBrowser: async (url) => {
          await fetch(url, { redirect: "follow" })
        }
      })
      // Break the exchange by pointing the token URL at a 404.
      const broken = {
        ...provider,
        auth: { ...provider.auth, tokenUrl: `${oauth.base}/no-such-path` }
      }
      try {
        await strategy.begin({ provider: broken })
        expect.unreachable()
      } catch (error) {
        expect(error.code).toBe("TOKEN_EXCHANGE_FAILED")
      }
    } finally {
      await oauth.close()
    }
  })
})
