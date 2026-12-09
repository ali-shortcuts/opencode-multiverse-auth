import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { validateOptions } from "../src/browser/runtime.mjs"
import { siteById, selectorMap } from "../src/browser/sites.mjs"
const root = new URL("../", import.meta.url)
const read = (path) => readFileSync(new URL(path, root), "utf8")

test("browser config example uses only supported sites/options/selectors", () => {
  const config = JSON.parse(read("examples/browser.json"))
  expect(Object.keys(config)).toEqual(["sites"])
  for (const [id, options] of Object.entries(config.sites)) {
    expect(() => validateOptions(options)).not.toThrow()
    expect(() => selectorMap(siteById(id), options.selectors)).not.toThrow()
  }
})
test("per-provider host options example cannot configure HTTP transport", () => {
  for (const [id, options] of Object.entries(JSON.parse(read("examples/plugin-options.json")))) {
    siteById(id)
    expect(() => validateOptions(options)).not.toThrow()
  }
})
test("offline smoke script registers exactly the seven providers with valid methods", () => {
  const run = Bun.spawnSync(["node", "examples/smoke.mjs"], { cwd: fileURLToPath(root) })
  expect(run.exitCode).toBe(0)
  const lines = run.stdout.toString().trim().split("\n")
  expect(lines).toHaveLength(7)
  expect(lines.every((line) => line.includes("auth=oauth") && line.includes("methods=2") && line.includes("initial-models=0"))).toBe(true)
  expect(lines.some((line) => line.includes("GemmaPlugin: id=gemma"))).toBe(true)
})
test("documentation distinguishes mapping, fixture tests, live verification and migration", () => {
  const readme = read("README.md")
  for (const text of ["magpie plugin add", "examples/", "BROWSER_MAPPING_REQUIRED", "not seven live-verified", "not native token streaming", "Remove those connections", "Google may refuse"]) expect(readme).toContain(text)
})
