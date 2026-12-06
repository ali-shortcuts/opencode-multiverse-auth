// test/auth-host.test.mjs
//
// The host-facing surface: the browser authorize flow (the host opens
// the URL, the callback awaits the capture), the provider actions, and
// the loader's fallback to a captured credential. The browser strategies
// run against the REAL loopback server (a real port on 127.0.0.1) with a
// fake browser that posts the capture itself — no real browser, no real
// provider, no real credentials.

import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { browserAuthorize, handleAuthAction } from "../src/auth/host.mjs"
import { infinallAdapter } from "../src/adapters/infinall.mjs"
import { arenaAdapter } from "../src/adapters/arena.mjs"
import { openVault } from "../src/core/vault.mjs"

const CANARY_JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "canary", exp: 9999999999 })).toString("base64url")}.canary-signature`

function tmpVaultPath(name) {
  return join(tmpdir(), `oma-host-${process.pid}-${name}.json`)
}

// The fake browser for the authorize flow: it receives the helper URL,
// fetches the helper page (proving it is served), then posts a capture
// to the loopback /capture with the state it read from the page.
async function fakeBrowserCapture(helperUrl, credential) {
  const page = await fetch(helperUrl)
  expect(page.status).toBe(200)
  const html = await page.text()
  const state = html.match(/var state = "([^"]+)"/)?.[1]
  expect(state).toBeTruthy()
  const captureUrl = helperUrl.replace(/\/helper$/, "/capture")
  const res = await fetch(captureUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state, kind: "access", value: credential })
  })
  expect(res.status).toBe(200)
}

describe("host: browserAuthorize", () => {
  test("Infinall: the host opens the helper URL and the callback resolves with the captured token", async () => {
    // The authorize flow's openBrowser is disabled (the host opens the
    // URL), so this test drives the flow the way the host does: it gets
    // the URL, then posts the capture itself.
    const vaultPath = tmpVaultPath("infinall")
    const flow = await browserAuthorize(infinallAdapter, { vaultPath })
    expect(flow.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/helper$/)
    expect(flow.instructions).toContain("bookmarklet")
    expect(flow.instructions).not.toContain(CANARY_JWT)

    // The host opens the URL (here: the fake browser posts a capture).
    const capture = fakeBrowserCapture(flow.url, CANARY_JWT)
    const result = await flow.callback()
    await capture
    expect(result).toEqual({ type: "success", key: CANARY_JWT, kind: "access" })
    // The captured credential is in the vault for the loader fallback.
    expect(openVault({ providerId: "infinall", path: vaultPath }).captured().value).toBe(CANARY_JWT)
  })

  test("Arena: authorize fails fast with the httpOnly explanation", async () => {
    try {
      await browserAuthorize(arenaAdapter, { vaultPath: tmpVaultPath("arena") })
      expect.unreachable()
    } catch (error) {
      expect(String(error.message)).toContain("httpOnly")
      expect(String(error.message)).toContain("paste")
    }
  })
})

describe("host: actions", () => {
  test("sign-in-status reports not signed in, then signed in after a capture", async () => {
    const vaultPath = tmpVaultPath("status")
    const ctx = { adapter: infinallAdapter, vaultPath, vaultEnabled: true }
    const before = await handleAuthAction("sign-in-status", ctx)
    expect(before).toEqual({ ok: true, signedIn: false, message: "Infinall: not signed in." })
    openVault({ providerId: "infinall", path: vaultPath }).capture({ kind: "access", value: CANARY_JWT })
    const after = await handleAuthAction("sign-in-status", ctx)
    expect(after.ok).toBe(true)
    expect(after.signedIn).toBe(true)
    expect(after.lastVerifiedAt).toBeGreaterThan(0)
    expect(after.message).toContain("Infinall: signed in")
    expect(after.message).not.toContain(CANARY_JWT)
  })

  test("an unknown action is named", async () => {
    const result = await handleAuthAction("fly-to-mars", { adapter: infinallAdapter })
    expect(result.ok).toBe(false)
    expect(result.message).toContain("fly-to-mars")
  })

  test("browser-sign-in for Arena reports the httpOnly limit instead of hanging", async () => {
    const result = await handleAuthAction("browser-sign-in", {
      adapter: arenaAdapter,
      vaultPath: tmpVaultPath("arena-action"),
      vaultEnabled: true
    })
    expect(result.ok).toBe(false)
    expect(result.message).toContain("httpOnly")
  })
})

describe("host: loader falls back to a captured credential", () => {
  test("the loader uses the vault capture when the host provides no credential", async () => {
    const vaultPath = tmpVaultPath("loader")
    openVault({ providerId: "infinall", path: vaultPath }).capture({ kind: "refresh", value: "canary-refresh" })
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const hooks = await InfinallAuthPlugin({}, { vaultPath })
    // The host provides no credential at all.
    const loaded = await hooks.auth.loader(async () => null)
    expect(loaded).toBeTruthy()
    expect(loaded.baseURL).toBe("https://api.infinall.ai/api/v1")
    expect(typeof loaded.fetch).toBe("function")
  })

  test("the loader still fails cleanly when neither the host nor the vault has a credential", async () => {
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const hooks = await InfinallAuthPlugin({}, { vaultPath: tmpVaultPath("loader-empty") })
    try {
      await hooks.auth.loader(async () => null)
      expect.unreachable()
    } catch (error) {
      expect(String(error.message)).toContain("No usable Infinall credential")
    }
  })
})
