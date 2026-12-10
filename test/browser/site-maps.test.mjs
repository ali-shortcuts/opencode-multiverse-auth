import { test, expect } from "bun:test"
import { SITES, siteById, selectorMap, requireChatMapping } from "../../src/browser/sites.mjs"
import { BrowserRuntime } from "../../src/browser/runtime.mjs"

const duck = {
  composer: 'textarea[name="user-prompt"]', send: 'button[type="submit"][aria-label="Ask"]',
  newChat: 'button:has-text("New Chat")', busy: 'button[aria-label="Stop generating"]',
  modelTrigger: 'button[data-testid="model-picker-button"]', modelOptions: 'button[role="menuitemradio"]', modelIdAttribute: "data-testid"
}
test("Duck.ai exposes the reviewed controls/picker but no invented final-answer mapping", () => {
  const map = selectorMap(siteById("duckai"))
  expect(map).toEqual(duck)
  expect(map.assistant).toBeUndefined()
  expect(map.done).toBeUndefined()
  expect(map.error).toBeUndefined()
  expect(() => requireChatMapping(map)).toThrow("BROWSER_MAPPING_REQUIRED: configure assistant;")
})

test("AskAI retains the three observed controls without inventing chat lifecycle or models", () => {
  const map = selectorMap(siteById("askai"))
  expect(map).toEqual({ composer: "#messageInput", newChat: "#newChatButton", send: "#sendButton" })
  for (const key of ["assistant", "busy", "done", "error", "modelSelect", "modelTrigger", "modelOptions", "modelIdAttribute"]) expect(map[key]).toBeUndefined()
  expect(() => requireChatMapping(map)).toThrow("BROWSER_MAPPING_REQUIRED")
})

test("partial maps remain setup-only and are not counted as completed maps", () => {
  const ready = SITES.filter((site) => {
    try { requireChatMapping(selectorMap(site)); return true } catch { return false }
  })
  expect(ready.map(({ id }) => id)).toEqual(["g4f", "gemma"])
  for (const id of ["duckai", "askai", "t3-chat", "infinall", "arena"]) {
    const runtime = new BrowserRuntime(id)
    try { expect(() => requireChatMapping(runtime.selectors)).toThrow("BROWSER_MAPPING_REQUIRED") }
    finally { void runtime.dispose() }
  }
  for (const id of ["t3-chat", "infinall", "arena"]) expect(siteById(id).selectors).toEqual({})
})

test("partial Duck.ai defaults permit a future reviewed answer map but reject invalid/mixed picker overrides", () => {
  // Fixture-only selectors, not proposed live selectors.
  const complete = selectorMap(siteById("duckai"), { assistant: ".fixture-final-answer" })
  expect(() => requireChatMapping(complete)).not.toThrow()
  expect(complete.modelTrigger).toBe(duck.modelTrigger)
  for (const fields of [{ modelSelect: "#fixture", modelTrigger: "#fixture-trigger" }, { modelIdAttribute: "onclick" }, { assistant: "" }]) {
    expect(() => selectorMap(siteById("duckai"), fields)).toThrow()
  }
  expect(() => selectorMap(siteById("askai"), { modelTrigger: "#fixture-trigger" })).toThrow("INVALID_MODEL_PICKER")
})

test("Gemma keeps final-answer separation and the reviewed production picker", () => {
  const map = selectorMap(siteById("gemma"))
  expect(map.assistant).toBe(".chat-markdown.bg-transparent.text-foreground")
  expect(map.modelTrigger).toBe('button[aria-haspopup="menu"]')
  expect(map.modelOptions).toBe('[role="menuitem"]:not(:has-text("Upgrade"))')
  expect(map.modelIdAttribute).toBe("text")
  expect(() => requireChatMapping(map)).not.toThrow()
})
