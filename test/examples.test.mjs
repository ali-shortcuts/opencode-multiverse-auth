// test/examples.test.mjs
//
// An example is a promise: "copy this and it works". These tests keep that
// promise honest by checking each example against the code. An example that
// names an option no source file reads, or a config file the tool does not
// have, sends the reader to a dead end they cannot diagnose.
//
// The first version of examples/ was exactly that: a hand-written
// opencode.jsonc with invented provider blocks. Neither magpie nor the
// reference plugin uses such a file — install is `magpie plugin add` plus
// `magpie plugin options`. These tests exist so a fiction like that cannot
// survive again.

import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = new URL("../", import.meta.url)
const read = (rel) => readFileSync(new URL(rel, root), "utf8")

const sources = () => {
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
      const rel = `${dir}${entry.name}`
      if (entry.isDirectory()) walk(`${rel}/`)
      else if (rel.endsWith(".mjs")) files.push(read(rel))
    }
  }
  walk("src/")
  files.push(read("index.mjs"))
  return files.join("\n")
}

const optionsRead = () => {
  const src = sources()
  return new Set([...src.matchAll(/opts\.([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => m[1]))
}

describe("examples: every option is one the code reads", () => {
  test("examples/options.test.json uses only real options", () => {
    const known = optionsRead()
    expect(known.size).toBeGreaterThan(20)
    const json = JSON.parse(read("examples/options.test.json"))
    for (const key of Object.keys(json)) {
      if (key.startsWith("$")) continue
      expect({ key, read: known.has(key) }).toEqual({ key, read: true })
    }
  })

  test("examples/plugin-options.json uses only real options", () => {
    const known = optionsRead()
    const json = JSON.parse(read("examples/plugin-options.json"))
    for (const lane of Object.keys(json)) {
      for (const key of Object.keys(json[lane])) {
        expect({ key, read: known.has(key) }).toEqual({ key, read: true })
      }
    }
  })

  test("the lanes in plugin-options.json are the adapters' ids", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    const json = JSON.parse(read("examples/plugin-options.json"))
    expect(Object.keys(json).sort()).toEqual([arenaAdapter.id, infinallAdapter.id].sort())
  })
})

describe("examples: the smoke script actually runs", () => {
  test("it loads both plugins and reports what they register", () => {
    // fileURLToPath, not URL.pathname: on Windows the latter is "/D:/a/…",
    // which is not a directory and makes spawn fail with ENOENT.
    const run = Bun.spawnSync(["node", "examples/smoke.mjs"], {
      cwd: fileURLToPath(root)
    })
    const out = run.stdout.toString()
    // A non-zero exit with empty stdout used to surface as a bare
    // "expected string to contain …", which says nothing about why. Report
    // what actually happened instead.
    if (run.exitCode !== 0 || !out) {
      throw new Error(
        `examples/smoke.mjs exited ${run.exitCode}\n` +
          `stdout: ${out || "(empty)"}\n` +
          `stderr: ${run.stderr.toString() || "(empty)"}`
      )
    }
    expect(out).toContain("InfinallAuthPlugin")
    expect(out).toContain("ArenaAuthPlugin")
    expect(out).toContain("id=infinall")
    expect(out).toContain("id=arena")
    expect(out).toContain("not advertised")
  }, 15_000)
})

describe("examples: install instructions match how magpie works", () => {
  test("README install path is plugin add, not a config file", () => {
    const readme = read("README.md")
    expect(readme).toContain("magpie plugin add")
    // magpie keeps plugin config in its own store; there is no opencode.json.
    expect(readme).not.toContain("opencode.json")
  })

  test("no example invents a config file that does not exist", () => {
    // Only the prose examples are checked: the fake lane's own README table
    // mentions opencode.json solely to say it is not used.
    const files = readdirSync(new URL("examples/", root)).filter((f) => f.endsWith(".json"))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect({ file, invents: read(`examples/${file}`).includes("opencode.json") }).toEqual({
        file,
        invents: false
      })
    }
  })

  test("README points at the examples", () => {
    expect(read("README.md")).toContain("examples/")
  })
})
