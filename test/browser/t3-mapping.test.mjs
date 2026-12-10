import { describe, test, expect } from "bun:test"
import { siteById, requireChatMapping, manualGoogleStatus } from "../../src/browser/sites.mjs"
import { BrowserRuntime } from "../../src/browser/runtime.mjs"
import { navigateSite, assertNavigationAllowed } from "../../src/browser/navigation.mjs"

// T3 Chat has a PARTIAL map from live probe evidence 2026-12-10
// (guest-only Playwright, 1 send, HTTP 200, no 429 on any attempt in
// that probe; the 18:31 429 is route-dependent). Composer, send, newChat
// and busy are reviewed; assistant/done/error are still missing, so
// requireChatMapping still fails closed and chat stays blocked.
// Picker items are unmapped (0 structured items), so the observed
// modelTrigger stays comment-only in sites.mjs. These tests pin the
// partial state. They invent no selector and perform no live browser,
// network, or send.
describe("t3-chat partial map: reviewed controls present, assistant still missing", () => {
  test("current entry: composer, send, newChat, busy reviewed; assistant/done/error absent", () => {
    const t3 = siteById("t3-chat")
    expect(t3.url).toBe("https://t3.chat/")
    expect(t3.anonymous).toBe(true)
    expect(t3.selectors.composer).toBe("textarea#chat-input")
    expect(t3.selectors.send).toBe('button[type="submit"][aria-label="Send message"]')
    expect(t3.selectors.newChat).toBe('a:has-text("New Chat")')
    expect(t3.selectors.busy).toBe('button:has-text("Cancel message")')
    for (const key of ["assistant", "done", "error", "modelSelect", "modelTrigger", "modelOptions", "modelIdAttribute"]) {
      expect(t3.selectors[key]).toBeUndefined()
    }
    // The observed modelTrigger button[aria-label^="Select model"] is
    // NOT a production selector: the picker triple is incomplete without
    // reviewed option elements, and a lone trigger throws
    // INVALID_MODEL_PICKER. It stays in the sites.mjs comment only.
  })
  test("requireChatMapping fails closed naming only the missing assistant", () => {
    expect(() => requireChatMapping(siteById("t3-chat").selectors)).toThrow("BROWSER_MAPPING_REQUIRED")
    expect(() => requireChatMapping(siteById("t3-chat").selectors)).toThrow("BROWSER_MAPPING_REQUIRED: configure assistant; see docs/BROWSER-MAPPING.md")
  })
  test("Google status not-offered: live DOM shows no Google option", () => {
    // Live probe 2026-12-10: zero Google buttons/links on the landing
    // AND after send, and the page body never mentions Google. No login
    // dialog was opened in that probe, so this is landing + after-send
    // evidence, not a claim about every dialog on the site.
    expect(manualGoogleStatus("t3-chat")).toBe("not-offered")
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
  test("google path: fails fast with BROWSER_GOOGLE_NOT_AVAILABLE before any launch", async () => {
    // Live probe 2026-12-10: no Google option exists in the T3 DOM
    // (landing and after send), so manualGoogleStatus is "not-offered"
    // and the Google check fails before the map check. No browser is
    // opened, no profile is created, and no Google error is invented.
    const runtime = new BrowserRuntime("t3-chat")
    const navigations = []
    let opened = 0
    const page = { goto: async (url) => { navigations.push(url); return { status: () => 200 } }, url: () => "https://t3.chat/" }
    runtime.context = async () => {
      opened++
      return { pages: () => [page], close: async () => {}, once: () => {}, off: () => {} }
    }
    try {
      await expect(runtime.authorize("google")).rejects.toThrow("BROWSER_GOOGLE_NOT_AVAILABLE")
      expect(opened).toBe(0)
      expect(navigations).toEqual([])
      expect(runtime.helpers.size).toBe(0)
      expect(runtime.authorization).toBeUndefined()
      expect(runtime.catalogues.size).toBe(0)
    } finally { await runtime.dispose() }
  })
  test("browser path: a 429 document stops authorization with BROWSER_RATE_LIMITED, no retry", async () => {
    // The browser/guest path keeps its setup-only launch for inspection,
    // so a live navigation failure still surfaces its real code instead
    // of being masked by the map check (which only the google/cookies
    // paths fail fast on).
    const runtime = new BrowserRuntime("t3-chat")
    let calls = 0
    const page = { goto: async () => { calls++; return { status: () => 429 } }, url: () => "https://t3.chat/" }
    runtime.context = async () => ({ pages: () => [page], close: async () => {}, once: () => {}, off: () => {} })
    try {
      await expect(runtime.authorize("browser")).rejects.toThrow("BROWSER_RATE_LIMITED")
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
