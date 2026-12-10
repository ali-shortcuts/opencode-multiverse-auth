import { test, expect } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BrowserRuntime } from "../../src/browser/runtime.mjs"

async function fixture(check, siteId = "duckai") {
  const runtime = new BrowserRuntime(siteId)
  const previous = process.env.MULTIVERSE_BROWSER_DIR
  const root = await realpath(await mkdtemp(join(tmpdir(), "multiverse-auth-reuse-")))
  process.env.MULTIVERSE_BROWSER_DIR = root
  const seen = { opened: 0, closed: 0, navigations: [], profiles: [] }
  runtime.context = async (profile) => {
    seen.opened++
    seen.profiles.push(profile)
    return { pages: () => [{ goto: async (url) => { seen.navigations.push(url); return { status: () => 200 } } }], close: async () => { seen.closed++ } }
  }
  try { await check(runtime, seen) }
  finally {
    await runtime.dispose()
    if (previous === undefined) delete process.env.MULTIVERSE_BROWSER_DIR
    else process.env.MULTIVERSE_BROWSER_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
}
async function cancel(runtime, flow) {
  for (const helper of runtime.helpers) helper.cancel()
  await expect(flow.callback()).rejects.toThrow("BROWSER_SIGN_IN_CANCELLED")
}

test("repeated simultaneous browser authorization reuses one pending profile and helper", async () => {
  await fixture(async (runtime, seen) => {
    const flows = await Promise.all(Array.from({ length: 8 }, () => runtime.authorize("browser")))
    expect(seen.opened).toBe(1)
    expect(new Set(seen.profiles).size).toBe(1)
    expect(new Set(flows.map((flow) => flow.url)).size).toBe(1)
    expect(flows.every((flow) => flow === flows[0])).toBe(true)
    expect(seen.navigations).toEqual(["https://duck.ai/"])
    expect(runtime.helpers.size).toBe(1)
    await cancel(runtime, flows[0])
    expect(seen.closed).toBe(1)
    const next = await runtime.authorize("browser")
    expect(next.url).not.toBe(flows[0].url)
    expect(seen.opened).toBe(2)
    await cancel(runtime, next)
  })
})

test("switching connection methods cannot open another profile while a flow is pending", async () => {
  await fixture(async (runtime, seen) => {
    const flow = await runtime.authorize("browser")
    await expect(runtime.authorize("cookies")).rejects.toThrow("BROWSER_SIGN_IN_IN_PROGRESS")
    expect(seen.opened).toBe(1)
    expect((await runtime.authorize("browser")).url).toBe(flow.url)
    await cancel(runtime, flow)
    const cookies = await runtime.authorize("cookies")
    expect(seen.opened).toBe(2)
    expect(seen.navigations).toEqual(["https://duck.ai/"])
    await cancel(runtime, cookies)
  })
})

test("failed browser startup releases authorization without caching a failed launch", async () => {
  await fixture(async (runtime, seen) => {
    const context = runtime.context
    runtime.context = async () => { throw new Error("BROWSER_LAUNCH_FAILED") }
    await expect(runtime.authorize()).rejects.toThrow("BROWSER_LAUNCH_FAILED")
    runtime.context = context
    const flow = await runtime.authorize()
    expect(seen.opened).toBe(1)
    await cancel(runtime, flow)
  })
})

test("a disposed runtime cannot open a new Chrome setup from a stale Connect action", async () => {
  await fixture(async (runtime, seen) => {
    await runtime.dispose()
    await expect(runtime.authorize()).rejects.toThrow("BROWSER_RUNTIME_CLOSED")
    expect(seen.opened).toBe(0)
    expect(runtime.helpers.size).toBe(0)
  })
})

for (const mode of ["browser", "cookies"]) {
  test(`closing the pending ${mode} website browser cancels its helper without waiting five minutes`, async () => {
    const { EventEmitter } = await import("node:events")
    await fixture(async (runtime) => {
      const context = new EventEmitter()
      let closed = false
      context.pages = () => closed ? [] : [{ goto: async () => ({ status: () => 200 }) }]
      context.close = async () => { if (!closed) { closed = true; context.emit("close") } }
      runtime.context = async () => context
      const flow = await runtime.authorize(mode)
      try {
        await context.close()
        const outcome = await Promise.race([
          flow.callback().then(() => "unexpected-success", (error) => error.message),
          new Promise((resolve) => setTimeout(() => resolve("still-pending"), 1000))
        ])
        expect(outcome).toBe("BROWSER_SIGN_IN_CANCELLED")
        expect(runtime.helpers.size).toBe(0)
        expect(runtime.authorization).toBeNull()
        expect(context.listenerCount("close")).toBe(0)
      } finally { await cancel(runtime, flow) }
    })
  })
}


test("manual Google opens only the website, reuses pending setup and exposes no cookie import", async () => {
  await fixture(async (runtime, seen) => {
    const flow = await runtime.authorize("google")
    expect(seen.navigations).toEqual(["https://gemmaai.online/chat"])
    expect((await runtime.authorize("google")).url).toBe(flow.url)
    await expect(runtime.authorize("browser")).rejects.toThrow("BROWSER_SIGN_IN_IN_PROGRESS")
    expect(seen.opened).toBe(1)
    expect(flow.instructions).toContain("manually")
    const html = await (await fetch(flow.url)).text()
    expect(html).toContain("Manual Google sign-in")
    expect(html).not.toContain('type="file"')
    expect(html).not.toContain('type="password"')
    const response = await fetch(`${flow.url}/cookies`, { method: "POST", headers: { origin: new URL(flow.url).origin } })
    expect(response.status).toBe(403)
    await cancel(runtime, flow)
  }, "gemma")
})

for (const id of ["duckai", "infinall"]) {
  test(`${id} manual Google does not invent support or open a replacement cookie flow`, async () => {
    await fixture(async (runtime, seen) => {
      await expect(runtime.authorize("google")).rejects.toThrow("BROWSER_GOOGLE_NOT_AVAILABLE")
      expect(seen.opened).toBe(0)
      expect(runtime.helpers.size).toBe(0)
    }, id)
  })
}
