import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { reviewPublicUI, REVIEW_PICKERS, reviewModelPicker } from "../../scripts/review-public-ui.mjs"

test("public review cannot accidentally inspect a local browser or run without explicit opt in", async () => {
  const previous = process.env.MULTIVERSE_PUBLIC_UI_REVIEW
  delete process.env.MULTIVERSE_PUBLIC_UI_REVIEW
  try { await expect(reviewPublicUI()).rejects.toThrow("PUBLIC_UI_REVIEW_OPT_IN_REQUIRED") }
  finally {
    if (previous === undefined) delete process.env.MULTIVERSE_PUBLIC_UI_REVIEW
    else process.env.MULTIVERSE_PUBLIC_UI_REVIEW = previous
  }
})
test("public review is not chat acceptance and has no login, typing, cookie or trace capture", () => {
  const source = readFileSync(new URL("../../scripts/review-public-ui.mjs", import.meta.url), "utf8")
  expect(source).toContain("liveChatVerified: false")
  expect(source).toContain("browser.newContext(")
  expect(source).not.toMatch(/\.(?:fill|addCookies|cookies|storageState|screenshot|launchPersistentContext)\s*\(/)
  expect(source).not.toContain("ignoreHTTPSErrors")
  expect(source).not.toContain("process.env.GITHUB_TOKEN")
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")
  expect(workflow).toContain("[public-ui-review]")
  expect(workflow).toContain("github.event_name == 'push'")
})

test("only three observed model triggers may be opened; missing/ambiguous triggers never click", async () => {
  expect(Object.keys(REVIEW_PICKERS).sort()).toEqual(["arena", "duckai", "gemma"])
  expect(await reviewModelPicker({}, "infinall")).toEqual({ status: "not-reviewed" })
  for (const count of [0, 2]) {
    const page = { locator: () => ({ filter: () => ({ count: async () => count }) }) }
    expect((await reviewModelPicker(page, "duckai")).status).toBe("missing-or-ambiguous-trigger")
  }
})

test("guest message research requires an independent explicit opt-in and is limited to G4F", () => {
  const source = readFileSync(new URL("../../scripts/review-public-ui.mjs", import.meta.url), "utf8")
  expect(source).toContain('site.id === "g4f"')
  expect(source).toContain('process.env.MULTIVERSE_GUEST_CHAT_REVIEW === "yes"')
  expect(source.match(/await sendChat\(/g)).toHaveLength(1)
  expect(source).toContain('prompt: "Reply with the single word OK."')
  expect(source).not.toContain("row.guestChat.response =")
})
