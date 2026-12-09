import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { reviewPublicUI } from "../../scripts/review-public-ui.mjs"

test("public review cannot accidentally inspect a local browser or run without explicit opt in", async () => {
  const previous = process.env.MULTIVERSE_PUBLIC_UI_REVIEW
  delete process.env.MULTIVERSE_PUBLIC_UI_REVIEW
  try { await expect(reviewPublicUI()).rejects.toThrow("PUBLIC_UI_REVIEW_OPT_IN_REQUIRED") }
  finally {
    if (previous === undefined) delete process.env.MULTIVERSE_PUBLIC_UI_REVIEW
    else process.env.MULTIVERSE_PUBLIC_UI_REVIEW = previous
  }
})
test("public review is not chat acceptance and has no login, click, typing, cookie or trace capture", () => {
  const source = readFileSync(new URL("../../scripts/review-public-ui.mjs", import.meta.url), "utf8")
  expect(source).toContain("liveChatVerified: false")
  expect(source).toContain("browser.newContext(")
  expect(source).not.toMatch(/\.(?:click|fill|press|addCookies|cookies|storageState|screenshot|launchPersistentContext)\s*\(/)
  expect(source).not.toContain("ignoreHTTPSErrors")
  expect(source).not.toContain("process.env.GITHUB_TOKEN")
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")
  expect(workflow).toContain("[public-ui-review]")
  expect(workflow).toContain("github.event_name == 'push'")
})
