import { test, expect } from "bun:test"
import { controlMetadata, ACTION_LABELS, CONTROL_SELECTOR, inspectionCommand, captureControls } from "../../bin/inspect-controls.mjs"

function node(tag, attrs = {}, text = "", parent = null) {
  const element = { tagName: tag.toUpperCase(), textContent: text, parentElement: parent, children: [], disabled: false,
    getAttribute: (name) => attrs[name] ?? null, getClientRects: () => [{}] }
  parent?.children.push(element)
  return element
}

test("inspection exports constant action hints and structural paths, never raw page metadata", () => {
  const root = node("html"), body = node("body", {}, "", root)
  const secret = "private-session@example.test"
  const a = node("button", { "aria-label": "Send message", title: secret, id: secret, class: secret }, "", body)
  const b = node("button", { "aria-label": secret, "aria-haspopup": "listbox", "aria-expanded": "true" }, secret, body)
  const c = node("textarea", { placeholder: secret, value: secret }, secret, body)
  const rows = controlMetadata([a, b, c], ACTION_LABELS)
  expect(rows[0].hints).toEqual(["send"])
  expect(rows[0].path).toBe("html:nth-of-type(1) > body:nth-of-type(1) > button:nth-of-type(1)")
  expect(rows[1].path).toEndWith("button:nth-of-type(2)")
  expect(rows[1].hints).toEqual([])
  expect(rows[1].popup).toBe("listbox")
  expect(rows[1].expanded).toBe("true")
  expect(JSON.stringify(rows)).not.toContain(secret)
  for (const key of ["textContent", "value", "title", "id", "class", "placeholder", "aria-label"]) expect(rows[0][key]).toBeUndefined()
})

test("inspection does not use fuzzy matches or reflect arbitrary attribute values", () => {
  const a = node("button", { role: "private-role", "aria-haspopup": "private-popup", "aria-selected": "private-state" }, "Send a message about my private account")
  const row = controlMetadata([a], ACTION_LABELS)[0]
  expect(row.hints).toEqual([])
  expect(row.path).toBeNull()
  expect(row.role).toBeUndefined()
  expect(row.popup).toBeUndefined()
  expect(row.selected).toBeUndefined()
  expect(JSON.stringify(row)).not.toContain("private")
})

test("inspection handles exact UI hints, hidden/disabled controls, and caps exported rows", () => {
  const a = node("button", { "aria-label": " NEW   CHAT ", "aria-disabled": "true" })
  a.getClientRects = () => []
  const b = node("button", { role: "menuitemradio", "aria-checked": "true" }, "unexported model name")
  const rows = controlMetadata([a, b], ACTION_LABELS)
  expect(rows[0].hints).toEqual(["newChat"])
  expect(rows[0].visible).toBe(false)
  expect(rows[0].disabled).toBe(true)
  expect(rows[1].role).toBe("menuitemradio")
  expect(rows[1].checked).toBe("true")
  expect(JSON.stringify(rows)).not.toContain("unexported model name")
  expect(controlMetadata(Array.from({ length: 510 }, () => a), ACTION_LABELS)).toHaveLength(500)
  expect(CONTROL_SELECTOR).toContain('[role="menuitemradio"]')
})

test("inspection accepts only bounded whole-second delays and explicit exit", () => {
  expect(inspectionCommand("")).toEqual({ seconds: 0 })
  expect(inspectionCommand(" Q ")).toEqual({ close: true })
  for (const seconds of [1, 10, 30]) expect(inspectionCommand(String(seconds))).toEqual({ seconds })
  for (const text of ["0", "31", "-1", "1.5", "1e2", "10;exit", "foo"]) expect(inspectionCommand(text)).toBeNull()
})

test("capture checks the origin and never performs focus, click or keyboard operations", async () => {
  const calls = []
  const page = {
    url: () => "https://duck.ai/",
    locator: (selector) => {
      calls.push(selector)
      return { evaluateAll: async () => ({ controls: [{ tag: "label" }], documentFocused: true }) }
    },
    evaluate: async () => true
  }
  const report = await captureControls(page, { url: "https://duck.ai/" })
  expect(report.documentFocused).toBe(true)
  expect(report.controls).toEqual([{ tag: "label" }])
  expect(calls).toHaveLength(1)
  page.url = () => "https://accounts.google.com/"
  await expect(captureControls(page, { url: "https://duck.ai/" })).rejects.toThrow("BROWSER_LOGIN_REQUIRED")
  expect(calls).toHaveLength(1)
  for (const delay of [-1, 31, NaN, 1.5]) await expect(captureControls(page, { url: "https://duck.ai/" }, delay)).rejects.toThrow("INVALID_CAPTURE_DELAY")
})

test("inspection includes native radio state without its value or raw label", () => {
  const input = node("input", { type: "radio", value: "private-model-id" })
  input.checked = true
  const label = node("label", {}, "private-model-label")
  const rows = controlMetadata([input, label], ACTION_LABELS)
  expect(rows[0].checked).toBe(true)
  expect(JSON.stringify(rows)).not.toContain("private-model")
  expect(CONTROL_SELECTOR).toContain('input[type="radio"]')
  expect(CONTROL_SELECTOR).toContain("[tabindex]")
})

test("inspection distinguishes detached nodes, deep paths and shadow paths instead of unexplained null", () => {
  const root = node("html"), body = node("body", {}, "", root)
  let parent = body
  for (let depth = 0; depth < 30; depth++) parent = node("div", {}, "", parent)
  const deep = node("button", {}, "", parent)
  const detached = node("button")
  detached.isConnected = false
  const host = node("div", {}, "", body)
  const shadowButton = node("button")
  const shadowRoot = { host, children: [shadowButton] }
  shadowButton.parentNode = shadowRoot
  shadowButton.getRootNode = () => shadowRoot
  const rows = controlMetadata([deep, detached, shadowButton], ACTION_LABELS)
  expect(rows[0].pathStatus).toBe("complete")
  expect(rows[0].path).not.toBeNull()
  expect(rows[1].pathStatus).toBe("detached")
  expect(rows[1].connected).toBe(false)
  expect(rows[2].pathStatus).toBe("complete")
  expect(rows[2].rootKind).toBe("shadow")
  expect(rows[2].path).toContain(" >> css=button")
})
