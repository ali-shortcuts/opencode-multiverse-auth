// test/selftest.test.mjs
//
// A self-test that fails when the installation is wrong, and passes when it is
// right. Both directions matter: a check that always passes is decoration.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

import { run, report } from "../src/core/selftest.mjs"
import { buildInfo, banner } from "../src/core/version.mjs"
import { parseInfinallEvent, parseArenaLine } from "../src/core/sse.mjs"

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

async function realRun() {
  const v1 = await import("../opencode.mjs")
  const v2 = await import("../opencode2.mjs")
  return run({ pkg, exports: { v1, v2 }, parseInfinall: parseInfinallEvent, parseArena: parseArenaLine })
}

describe("selftest: the real installation passes", () => {
  test("every check passes on this checkout", async () => {
    const result = await realRun()
    const failed = result.checks.filter((c) => !c.ok)
    expect(failed).toEqual([])
    expect(result.ok).toBe(true)
  })

  test("the report is short enough to paste into a bug", async () => {
    const text = report(await realRun())
    expect(text.split("\n").length).toBeLessThan(16)
    expect(text).toContain("self-test: pass")
  })
})

describe("selftest: it actually catches broken installs", () => {
  test("a 1.x entry that leaks _internal fails", async () => {
    const v1 = { InfinallAuthPlugin: () => ({}), _internal: () => ({}) }
    const result = run({ pkg, exports: { v1 }, parseInfinall: parseInfinallEvent })
    const check = result.checks.find((c) => c.id === "v1-exports-plugins-only")
    expect(check.ok).toBe(false)
  })

  test("a 2.x entry with no setup fails", () => {
    const v2 = { default: { id: "x" } }
    const result = run({ pkg, exports: { v2 } })
    const check = result.checks.find((c) => c.id === "v2-entry-shape")
    expect(check.ok).toBe(false)
  })

  test("pointing exports['.'] at the wrong file fails", () => {
    const broken = { ...pkg, exports: { ".": "./index.mjs" } }
    const result = run({ pkg: broken })
    const check = result.checks.find((c) => c.id === "pkg-exports-2x")
    expect(check.ok).toBe(false)
  })

  test("a declared dependency fails", () => {
    const broken = { ...pkg, dependencies: { leftpad: "1.0.0" } }
    const result = run({ pkg: broken })
    const check = result.checks.find((c) => c.id === "pkg-no-deps")
    expect(check.ok).toBe(false)
  })

  test("a parser that drifts from its fixtures fails", () => {
    const result = run({ parseInfinall: () => ({ kind: "ignore" }) })
    const check = result.checks.find((c) => c.id === "parser-infinall")
    expect(check.ok).toBe(false)
  })

  test("the whole run is marked failed when any check fails", () => {
    const result = run({ pkg: { ...pkg, main: "./wrong.mjs" } })
    expect(result.ok).toBe(false)
    expect(report(result)).toContain("self-test: FAIL")
  })
})

describe("version: the build is identifiable", () => {
  test("version matches package.json", () => {
    expect(buildInfo().version).toBe(pkg.version)
  })

  test("the runtime is named", () => {
    const b = buildInfo()
    expect(["bun", "node"]).toContain(b.runtime)
    expect(b.runtimeVersion).not.toBe("?")
  })

  test("the banner is one safe line", () => {
    const line = banner()
    expect(line.startsWith("opencode-multiverse-auth/")).toBe(true)
    expect(line.split("\n").length).toBe(1)
    expect(line).not.toContain("undefined")
  })
})
