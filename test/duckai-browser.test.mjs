import { expect, test } from "bun:test"
import { openDuckAiBrowser } from "../src/auth/duckai-browser.mjs"
import { ArenaApiPlugin, ArenaAuthPlugin, InfinallAuthPlugin } from "../opencode.mjs"

test("Duck.ai handoff only opens the fixed HTTPS homepage", async () => {
  const opened = []
  const result = await openDuckAiBrowser(async (...args) => { opened.push(args) })
  expect(opened).toEqual([["https://duck.ai/"]])
  expect(result).toMatchObject({ ok: true, url: "https://duck.ai/" })
  expect(result.message).toContain("no plugin data was sent")
})

test("Duck.ai handoff provides a clean manual link if browser launch fails", async () => {
  const result = await openDuckAiBrowser(async () => { throw new Error("local browser details") })
  expect(result).toMatchObject({ ok: false, url: "https://duck.ai/" })
  expect(result.message).not.toContain("local browser details")
})

test("Duck.ai is an action on existing bridges, not a host credential or model provider", async () => {
  for (const plugin of [ArenaApiPlugin, ArenaAuthPlugin, InfinallAuthPlugin]) {
    const hooks = await plugin({}, { vault: false })
    const config = { provider: {} }
    await hooks.config(config)
    expect(Object.keys(config.provider)).toEqual([hooks.auth.provider])
    expect(hooks.auth.actions.map(({ id }) => id)).toContain("duckai-browser")
    expect(hooks.auth.methods.map(({ label }) => label).join(" ")).not.toContain("Duck.ai")
    const models = await hooks.provider.models({}, {})
    expect(Object.keys(models).some((id) => /duck[.-]?ai/i.test(id))).toBe(false)
  }
})
