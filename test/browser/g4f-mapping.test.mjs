import { describe, test, expect } from "bun:test"
import { siteById, requireChatMapping, manualGoogleStatus } from "../../src/browser/sites.mjs"
import { parseSiteCookies, MAX_COOKIE_BYTES } from "../../src/browser/cookies.mjs"
import { BrowserRuntime } from "../../src/browser/runtime.mjs"

// G4F live evidence 2026-12-10 (guest-only Playwright, two fresh profiles,
// 0 sends): the first-visit gate is a same-origin full-viewport
// iframe.hljs-iframe[title="Language selection"] that does not clear on its
// own (present after a 20 s wait, after reload, and on a second fresh
// profile); elementFromPoint at New Chat/composer hits the iframe and at Send
// hits div#g4f-cake-panel; no Google button exists anywhere in the reviewed
// UI; #model populates behind the gate (1 empty-value option at load, 94
// enabled options at ~25-27 s); assistant/done/error remain unproven
// (0 .message in every snapshot). These tests pin the honest fail-closed
// behaviour that follows from that evidence. They invent no selector and
// perform no live browser, network, or send action.
describe("g4f map is complete-shaped but live-blocked by the language gate", () => {
  test("current map: reviewed controls present, done/error absent, assistant unvalidated default", () => {
    const g4f = siteById("g4f")
    expect(g4f.url).toBe("https://g4f.dev/chat/")
    expect(g4f.anonymous).toBe(true)
    expect(g4f.selectors.composer).toBe("#userInput")
    expect(g4f.selectors.send).toBe("#sendButton")
    expect(g4f.selectors.newChat).toBe('button[aria-label="Start a new conversation"]')
    // Source-reviewed default only: never observed against a completed
    // response (0 .message live 2026-12-10). Kept as-is; removing it or
    // replacing it without live DOM evidence would invent a map.
    expect(g4f.selectors.assistant).toBe(".message:has(> .assistant) .content_inner")
    expect(g4f.selectors.busy).toBe(".stop_generating:not(.stop_generating-hidden)")
    expect(g4f.selectors.modelSelect).toBe("#model")
    expect(g4f.selectors.done).toBeUndefined()
    expect(g4f.selectors.error).toBeUndefined()
    expect(g4f.selectors.modelTrigger).toBeUndefined()
    expect(g4f.selectors.modelOptions).toBeUndefined()
    expect(g4f.selectors.modelIdAttribute).toBeUndefined()
    expect(manualGoogleStatus("g4f")).toBe("not-offered")
  })
  test("requireChatMapping passes structurally; that is not live verification", () => {
    // Complete-shaped only. The language gate still blocks every click and
    // no completed response has ever been observed, so liveChatVerified
    // stays false for G4F. This pin keeps a future map change deliberate.
    expect(() => requireChatMapping(siteById("g4f").selectors)).not.toThrow()
  })
  test("manual Google fails closed before any browser launch", async () => {
    const runtime = new BrowserRuntime("g4f")
    try {
      await expect(runtime.authorize("google")).rejects.toThrow("BROWSER_GOOGLE_NOT_AVAILABLE: G4F Chat does not offer Continue with Google; use guest access or paste own site cookies instead")
      expect(runtime.contexts.size).toBe(0)
      expect(runtime.helpers.size).toBe(0)
    } finally { await runtime.dispose() }
  })
  test("cookie-paste offers the enabled local field for g4f; the map does not block it", async () => {
    const runtime = new BrowserRuntime("g4f")
    try {
      const flow = await runtime.authorize("cookie-paste")
      try {
        const html = await (await fetch(flow.url)).text()
        expect(html).toContain('<textarea id="site-cookies"')
        expect(html).not.toContain(' disabled></textarea>')
        expect(html).toContain("Never paste Google cookies")
        expect(html).not.toContain("Cookie import is unavailable until the chat map is configured")
        expect(flow.instructions).toContain("Paste your own selected-site JSON cookie export")
        expect(runtime.contexts.size).toBe(0)
      } finally {
        for (const helper of runtime.helpers) helper.cancel()
        await expect(flow.callback()).rejects.toThrow("BROWSER_SIGN_IN_CANCELLED")
      }
    } finally { await runtime.dispose() }
  })
})

describe("g4f cookie validation is site-only and refuses Google cookies by name", () => {
  const cookie = { name: "session", value: "synthetic-only", domain: "g4f.dev", path: "/", httpOnly: true, secure: true, sameSite: "lax" }
  const parse = (rows) => parseSiteCookies(JSON.stringify(rows), siteById("g4f"))
  test("accepts g4f.dev cookies only", () => {
    expect(parse([cookie])[0]).toEqual({ ...cookie, sameSite: "Lax" })
    expect(parse([{ ...cookie, domain: ".g4f.dev" }])[0].domain).toBe(".g4f.dev")
  })
  for (const domain of ["google.com", ".google.com", "accounts.google.com"]) {
    test(`rejects Google cookie domain ${domain} as COOKIE_IMPORT_GOOGLE_NOT_ALLOWED`, () => {
      expect(() => parse([{ ...cookie, domain }])).toThrow("COOKIE_IMPORT_GOOGLE_NOT_ALLOWED")
    })
  }
  test("rejects other sites as wrong-site, and expired/duplicate/partitioned/oversized exports", () => {
    expect(() => parse([{ ...cookie, domain: "duck.ai" }])).toThrow("COOKIE_IMPORT_WRONG_SITE")
    expect(() => parse([{ ...cookie, expires: 1 }])).toThrow("COOKIE_IMPORT_EXPIRED")
    expect(() => parse([cookie, cookie])).toThrow("COOKIE_IMPORT_INVALID")
    expect(() => parse([{ ...cookie, partitioned: true }])).toThrow("COOKIE_IMPORT_INVALID")
    expect(() => parse([{ ...cookie, partitionKey: { topLevelSite: "https://g4f.dev" } }])).toThrow("COOKIE_IMPORT_INVALID")
    expect(() => parse(Array.from({ length: 101 }, (_, i) => ({ ...cookie, name: `session-${i}` })))).toThrow("COOKIE_IMPORT_INVALID")
    expect(() => parseSiteCookies("x".repeat(MAX_COOKIE_BYTES + 1), siteById("g4f"))).toThrow("COOKIE_IMPORT_INVALID")
  })
})
