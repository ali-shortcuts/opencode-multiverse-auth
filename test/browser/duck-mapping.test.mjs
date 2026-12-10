import { describe, test, expect } from "bun:test"
import { siteById, requireChatMapping, manualGoogleStatus } from "../../src/browser/sites.mjs"
import { VERIFIED_USER_MESSAGE } from "../../scripts/review-duckai-ui.mjs"

// Duck.ai fails closed until a reviewed assistant selector exists.
// This test pins the exact missing keys. It is expected to PASS on
// the current code. It invents no selector and performs no live
// browser, network, or send action.
describe("duckai map is incomplete until assistant is reviewed", () => {
  test("current partial map: reviewed controls present, assistant/done/error absent", () => {
    const duck = siteById("duckai")
    expect(duck.url).toBe("https://duck.ai/")
    expect(duck.anonymous).toBe(true)
    expect(duck.selectors.composer).toBe('textarea[name="user-prompt"]')
    expect(duck.selectors.send).toBe('button[type="submit"][aria-label="Ask"]')
    expect(duck.selectors.newChat).toBe('button:has-text("New Chat")')
    expect(duck.selectors.busy).toBe('button[aria-label="Stop generating"]')
    expect(duck.selectors.modelTrigger).toBe('button[data-testid="model-picker-button"]')
    expect(duck.selectors.modelOptions).toBe('button[role="menuitemradio"]')
    expect(duck.selectors.modelIdAttribute).toBe("data-testid")
    expect(duck.selectors.assistant).toBeUndefined()
    expect(duck.selectors.done).toBeUndefined()
    expect(duck.selectors.error).toBeUndefined()
    expect(manualGoogleStatus("duckai")).toBe("not-offered")
  })
  test("requireChatMapping fails closed naming assistant", () => {
    expect(() => requireChatMapping(siteById("duckai").selectors)).toThrow("BROWSER_MAPPING_REQUIRED")
    expect(() => requireChatMapping(siteById("duckai").selectors)).toThrow("assistant")
  })
  test("radio picker trio is complete in form", () => {
    const selectors = siteById("duckai").selectors
    expect(selectors.modelTrigger).toBe('button[data-testid="model-picker-button"]')
    expect(selectors.modelOptions).toBe('button[role="menuitemradio"]')
    expect(selectors.modelIdAttribute).toBe("data-testid")
    expect(selectors.modelSelect).toBeUndefined()
  })
  test("user-message locator is verified live; it marks user turns only, not the assistant", () => {
    // Live DOM (Playwright, 2026-12-10): the user turn is
    // div[data-testid="user-message"][data-user-prompt="true"]. The hashed
    // class observed there is never pinned. This locator proves an empty
    // user history when its count is 0; it does not supply the missing
    // assistant/done/error selectors and is not part of the chat map.
    expect(VERIFIED_USER_MESSAGE).toBe('[data-testid="user-message"]')
    expect(siteById("duckai").selectors.assistant).toBeUndefined()
    expect(() => requireChatMapping(siteById("duckai").selectors)).toThrow("assistant")
  })
})
