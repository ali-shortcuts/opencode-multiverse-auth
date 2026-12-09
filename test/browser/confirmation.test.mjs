import { test, expect } from "bun:test"
import { confirmationPage } from "../../src/browser/confirmation.mjs"

test("confirmation is nonce-protected, loopback-only, no credential form", async () => {
  let validated = 0
  const helper = await confirmationPage({ label: "Duck.ai", validate: async () => { validated++ } })
  const origin = new URL(helper.url).origin
  try {
    const page = await fetch(helper.url)
    expect(page.headers.get("cache-control")).toBe("no-store")
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
    const html = await page.text()
    expect(html).not.toContain("<input")
    expect(validated).toBe(0)
    expect((await fetch(`${origin}/wrong`)).status).toBe(403)
    expect((await fetch(helper.url, { method: "POST", headers: { origin: "https://evil.test" } })).status).toBe(403)
    expect((await fetch(helper.url, { method: "POST" })).status).toBe(403)
    expect((await fetch(helper.url, { method: "POST", body: "cookie=must-not-be-accepted", headers: { origin } })).status).toBe(403)
    expect((await fetch(helper.url, { method: "POST", headers: { origin } })).status).toBe(200)
    await helper.completion
    expect(validated).toBe(1)
  } finally { helper.cancel() }
})
test("not-ready session can retry confirmation without leaking validation errors", async () => {
  let ready = false
  const helper = await confirmationPage({ label: "Arena", validate: async () => { if (!ready) throw new Error("secret-cookie") } })
  const origin = new URL(helper.url).origin
  try {
    const denied = await fetch(helper.url, { method: "POST", headers: { origin } })
    expect(denied.status).toBe(409)
    expect(await denied.text()).not.toContain("secret-cookie")
    ready = true
    expect((await fetch(helper.url, { method: "POST", headers: { origin } })).status).toBe(200)
    await helper.completion
  } finally { helper.cancel() }
})
test("expiry and cancellation settle the pending host flow", async () => {
  const helper = await confirmationPage({ label: "Arena", validate: async () => {}, timeoutMs: 20 })
  await expect(helper.completion).rejects.toThrow("BROWSER_SIGN_IN_TIMEOUT")
  const cancelled = await confirmationPage({ label: "Arena", validate: async () => {} })
  cancelled.cancel()
  await expect(cancelled.completion).rejects.toThrow("BROWSER_SIGN_IN_CANCELLED")
})
