import { describe, test, expect } from "bun:test"
import { siteById, requireChatMapping, manualGoogleStatus } from "../../src/browser/sites.mjs"
import { BrowserRuntime } from "../../src/browser/runtime.mjs"
import { navigateSite, assertNavigationAllowed } from "../../src/browser/navigation.mjs"

// T3 Chat has no map at all until reviewed live DOM evidence exists.
// Live re-check 2026-12-10 18:31 Asia/Kabul: ONE guest page load of
// https://t3.chat/ returned HTTP 429 again (BROWSER_RATE_LIMITED, no
// retry, no second load), so no DOM could be inspected from this VM.
// These tests pin the fail-closed behaviour. They invent no selector,
// promote no candidate, and perform no live browser, network, or send.
describe("t3-chat map is absent until every field is reviewed", () => {
  test("current entry: no selectors, guest flag in code only", () => {
    const t3 = siteById("t3-chat")
    expect(t3.url).toBe("https://t3.chat/")
    expect(t3.anonymous).toBe(true)
    expect(t3.selectors).toEqual({})
    for (const key of ["composer", "send", "newChat", "assistant", "busy", "done", "error", "modelSelect", "modelTrigger", "modelOptions", "modelIdAttribute"]) {
      expect(t3.selectors[key]).toBeUndefined()
    }
    // The owner-reported textarea#chat-input candidate is NOT a
    // production selector: it was reported among two textareas with
    // no proof of visibility, editability, or uniqueness. It must
    // stay absent here until live DOM evidence resolves the
    // two-textarea ambiguity. No generic "textarea" default either.
  })
  test("requireChatMapping fails closed naming all five missing items", () => {
    expect(() => requireChatMapping(siteById("t3-chat").selectors)).toThrow("BROWSER_MAPPING_REQUIRED")
    expect(() => requireChatMapping(siteById("t3-chat").selectors)).toThrow("composer, send, newChat, assistant, busy or done")
  })
  test("Google status if-offered is the unreviewed default, not proof Google is offered", () => {
    // No Google button has ever been observed for T3 Chat: the only
    // live evidence is HTTP 429 with no DOM delivered. "if-offered"
    // must not be read as an offered method, and must become
    // "not-offered" if live DOM evidence shows no Google option.
    expect(manualGoogleStatus("t3-chat")).toBe("if-offered")
  })
})

describe("t3-chat HTTP 429 is a bounded stop with no retry", () => {
  test("document 429 maps to BROWSER_RATE_LIMITED on exactly one load", async () => {
    let calls = 0
    const page = { goto: async () => { calls++; return { status: () => 429 } } }
    await expect(navigateSite(page, siteById("t3-chat"))).rejects.toThrow("BROWSER_RATE_LIMITED")
    expect(calls).toBe(1)
    // The denied page stays blocked on inspection: the 429 DOM must
    // never be re-read as models.
    expect(() => assertNavigationAllowed(page)).toThrow("BROWSER_RATE_LIMITED")
    expect(calls).toBe(1)
  })
})

describe("t3-chat two-path auth stays setup-only while the map is missing", () => {
  test("google path: manual user click only, confirmation still blocked by the missing map", async () => {
    const runtime = new BrowserRuntime("t3-chat")
    const navigations = []
    let opened = 0, closed = 0
    const page = { goto: async (url) => { navigations.push(url); return { status: () => 200 } }, url: () => "https://t3.chat/" }
    runtime.context = async () => {
      opened++
      return { pages: () => [page], close: async () => { closed++ }, once: () => {}, off: () => {} }
    }
    try {
      const flow = await runtime.authorize("google")
      expect(opened).toBe(1)
      expect(navigations).toEqual(["https://t3.chat/"])
      // Plugin never clicks Google: sign-in is manual-only, and the
      // helper says so. Confirmation checks chat/models, not identity.
      expect(flow.instructions).toContain("Manual Google sign-in")
      expect(flow.instructions).toContain("never clicks Google")
      expect(flow.instructions).toContain("not configured")
      const html = await (await fetch(flow.url)).text()
      expect(html).toContain("BROWSER_MAPPING_REQUIRED")
      expect(html).toContain("Manual Google sign-in")
      expect(html).toContain("not a successful plugin connection")
      const denied = await fetch(flow.url, { method: "POST", headers: { origin: new URL(flow.url).origin } })
      expect(denied.status).toBe(409)
      expect(await denied.text()).toContain("BROWSER_MAPPING_REQUIRED")
      expect(runtime.catalogues.size).toBe(0)
      await runtime.dispose()
      await expect(flow.callback()).rejects.toThrow("BROWSER_SIGN_IN_CANCELLED")
      expect(closed).toBe(1)
    } finally { await runtime.dispose() }
  })
  test("google path: a 429 document stops authorization with BROWSER_RATE_LIMITED, no retry", async () => {
    const runtime = new BrowserRuntime("t3-chat")
    let calls = 0
    const page = { goto: async () => { calls++; return { status: () => 429 } }, url: () => "https://t3.chat/" }
    runtime.context = async () => ({ pages: () => [page], close: async () => {}, once: () => {}, off: () => {} })
    try {
      await expect(runtime.authorize("google")).rejects.toThrow("BROWSER_RATE_LIMITED")
      expect(calls).toBe(1)
    } finally { await runtime.dispose() }
  })
  test("cookie-paste path: import refused while the map is missing, no browser opened", async () => {
    const runtime = new BrowserRuntime("t3-chat")
    let opened = 0
    runtime.context = async () => { opened++; throw new Error("must not launch a browser while the map is missing") }
    try {
      const flow = await runtime.authorize("cookie-paste")
      expect(opened).toBe(0)
      expect(flow.instructions).toContain("cookies cannot repair the missing map")
      expect(flow.instructions).toContain("No website browser or Google is opened")
      const html = await (await fetch(flow.url)).text()
      expect(html).toContain("BROWSER_MAPPING_REQUIRED")
      expect(html).toContain("Import is disabled because the chat map is missing")
      // Even a well-formed own-site export is refused before parsing:
      // the gate is the missing map, not the cookie content.
      const form = new FormData()
      form.set("cookies", JSON.stringify([{ name: "fixture", value: "fixture", domain: "t3.chat", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, expirationDate: 1893456000 }]))
      const denied = await fetch(`${flow.url}/cookies`, { method: "POST", headers: { origin: new URL(flow.url).origin }, body: form })
      expect(denied.status).toBe(409)
      expect(await denied.text()).toContain("BROWSER_MAPPING_REQUIRED")
      await runtime.dispose()
      await expect(flow.callback()).rejects.toThrow("BROWSER_SIGN_IN_CANCELLED")
    } finally { await runtime.dispose() }
  })
})
