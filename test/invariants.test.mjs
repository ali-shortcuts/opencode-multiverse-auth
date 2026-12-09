import { test, expect } from "bun:test"
import { readdirSync, readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const root = new URL("../", import.meta.url)
const read = (path) => readFileSync(new URL(path, root), "utf8")
const runtime = readdirSync(new URL("src/browser/", root)).filter((file) => file.endsWith(".mjs")).map((file) => read(`src/browser/${file}`)).join("\n")

test("browser transport cannot call remote APIs or extract session secrets", () => {
  // Host fetch is only a local SDK-shaped function. It never calls global fetch.
  for (const banned of [/\bfetch\s*\(/, /\b(?:context|page)\.request\b/, /\.cookies\s*\(/, /\.storageState\s*\(/, /localStorage/, /sessionStorage/, /\.route\s*\(/, /\.on\(["'](?:request|response)["']/, /grant_type=/, /\/nextjs-api\//, /\/auth\/refresh/]) {
    // provider.mjs defines the host's fetch method, not a network call.
    const source = runtime.replace("async fetch(input, init = {})", "async hostTransport(input, init = {})")
    expect(banned.test(source)).toBe(false)
  }
  expect(runtime).toContain("launchPersistentContext")
  expect(runtime).toContain("headless: false")
})
test("no stealth, CAPTCHA solver, downloads, token tracing or automatic provider fallback", () => {
  for (const banned of ["ignoreHTTPSErrors: true", "--disable-web-security", "--no-sandbox", "tracing.start", "recordHar", "solveCaptcha", "stealth", "api.openai.com", "openrouter.ai", "api.infinall.ai"]) expect(runtime).not.toContain(banned)
  expect(runtime).toContain("acceptDownloads: false")
  expect(read("src/browser/provider.mjs")).toContain("maxRetries: 0")
})
test("old API adapters, protocol replayers and manual capture are physically removed", () => {
  for (const path of ["src/adapters/arena-api.mjs", "src/adapters/askai-api.mjs", "src/adapters/openrouter.mjs", "src/adapters/openai-compatible.mjs", "src/registry.mjs", "src/auth/capture-server.mjs", "src/auth/strategies/manual-paste.mjs"]) expect(existsSync(new URL(path, root))).toBe(false)
})
test("the browser-only rule is documented for future agents", () => {
  const rules = read("AGENTS.md")
  expect(rules).toContain("BROWSER-ONLY")
  expect(rules).toContain("Google")
  expect(rules).toContain("Never")
})
test("no production browser/profile state is tracked", () => {
  expect(read(".gitignore")).toContain("browser-profiles/")
})
