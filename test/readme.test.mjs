// test/readme.test.mjs
//
// README.md makes specific, checkable claims: the account cap, the file mode,
// the test count, which entry point does what, which lane supports what. A
// README that drifts is worse than none, because it is what people trust
// before they read code. These tests check the claims that can be checked.

import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"

const root = new URL("../", import.meta.url)
const readme = readFileSync(new URL("README.md", root), "utf8")
const read = (rel) => readFileSync(new URL(rel, root), "utf8")

describe("readme: numbers match reality", () => {
  test("the documented file count matches the test files on disk", () => {
    const claimed = readme.match(/#\s*(\d+)\s+tests across (\d+) files/)
    expect(claimed).not.toBeNull()
    const files = readdirSync(new URL("test/", root)).filter((f) => f.endsWith(".test.mjs"))
    expect({ claimed: Number(claimed[2]), onDisk: files.length }).toEqual({
      claimed: files.length,
      onDisk: files.length
    })
  })

  test("the documented account cap is the one the vault enforces", () => {
    const claimed = readme.match(/capped at (\d+) accounts/)
    expect(claimed).not.toBeNull()
    const vault = read("src/core/vault.mjs")
    const cap = vault.match(/MAX_ENTRIES\s*=\s*(\d+)/)
    expect(cap).not.toBeNull()
    expect(Number(claimed[1])).toBe(Number(cap[1]))
  })

  test("the documented file mode is the one the vault writes", () => {
    expect(readme).toContain("0600")
    const vault = read("src/core/vault.mjs")
    expect(vault).toContain("0o600")
    expect(vault).toContain("0o700")
  })

  test("the documented vault override exists in the code", () => {
    expect(readme).toContain("MAGPIE_MULTIVERSE_VAULT")
    const vault = read("src/core/vault.mjs")
    expect(vault).toContain("MAGPIE_MULTIVERSE_VAULT")
  })
})

describe("readme: entry points are described as they behave", () => {
  test("opencode.mjs is plugins only, as documented", async () => {
    const v1 = await import("../opencode.mjs")
    expect(Object.keys(v1).sort()).toEqual([
      "ArenaApiPlugin", "ArenaAuthPlugin", "AskAIApiPlugin", "AskAIPlugin", "DuckAIPlugin", "G4FFreePlugin",
      "G4FGroqPlugin", "G4FPlugin", "GemmaOpenRouterPlugin", "InfinallAuthPlugin", "OpenRouterPlugin", "T3ChatPlugin"
    ])
    expect(v1._internal).toBeUndefined()
  })

  test("index.mjs carries _internal, as documented", async () => {
    const full = await import("../index.mjs")
    expect(full._internal).toBeTruthy()
  })

  test("opencode2.mjs default is { id, setup }, as documented", async () => {
    const v2 = await import("../opencode2.mjs")
    expect(typeof v2.default.setup).toBe("function")
    expect(typeof v2.default.id).toBe("string")
  })
})

describe("readme: capability claims match the adapters", () => {
  test("both lanes are documented as attachment-free, and they are", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    expect(readme).toContain("attachment: false")
    expect(infinallAdapter.modelDefaults.attachment).toBe(false)
    expect(arenaAdapter.modelDefaults.attachment).toBe(false)
  })

  test("the documented option names are the ones the code reads", () => {
    // The options table names each key; every one must appear as opts.<key>.
    const src = [
      read("src/registry.mjs"),
      read("src/adapters/infinall.mjs"),
      read("src/adapters/arena.mjs")
    ].join("\n")
    const names = [...readme.matchAll(/\|\s*`([a-zA-Z][a-zA-Z0-9]*)`\s*\|/g)].map((m) => m[1])
    expect(names.length).toBeGreaterThan(10)
    for (const name of new Set(names)) {
      expect({ name, read: src.includes(`opts.${name}`) }).toEqual({ name, read: true })
    }
  })

  test("the documented provider ids are the adapters' ids", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    expect(readme).toContain("magpie plugin options infinall")
    expect(readme).toContain("magpie plugin options arena")
    expect(infinallAdapter.id).toBe("infinall")
    expect(arenaAdapter.id).toBe("arena")
  })
})

describe("readme: it does not promise what the code refuses", () => {
  test("no claim of uploads or unrestricted Arena; browser sign-in is described honestly", () => {
    // Uploads and unrestricted Arena are still things the project does
    // not do. Browser sign-in IS offered now (2.4.0), but only with the
    // honest limit stated: httpOnly cookies cannot be read by the browser
    // page, and Arena has no browser path at all.
    expect(readme).not.toMatch(/upload (a )?(file|image)/i)
    expect(readme).toMatch(/httpOnly/i)
    expect(readme).toMatch(/browser sign-in is .*not available.*for arena/i)
    expect(readme).not.toMatch(/sign in with your browser and we (will )?read (the|your) cookie/i)
  })

  test("Arena is described as single-account behind a flag", () => {
    expect(readme.toLowerCase()).toContain("single account")
  })
})
