// test/vault-captured.test.mjs
//
// The vault schema v2: the `captured` namespace (the most recent
// browser-captured credential per provider) and the v1 -> v2 migration.
// A v1 store's rotated entries must survive the upgrade, and no user is
// forced to re-authenticate by it. All paths are temp files; the real
// vault is never touched.

import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { openVault, keyFor } from "../src/core/vault.mjs"

function tmpPath(name) {
  const dir = join(tmpdir(), `oma-vault-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  return join(dir, name)
}

describe("vault: captured namespace", () => {
  test("a captured credential is stored and read back, per provider", () => {
    const path = tmpPath("captured.json")
    const infinall = openVault({ providerId: "infinall", path })
    const arena = openVault({ providerId: "arena", path })
    expect(infinall.capture({ kind: "access", value: "canary-jwt" })).toBe(true)
    expect(arena.capture({ kind: "cookie", value: "base64-canary" })).toBe(true)
    expect(infinall.captured()).toEqual({ kind: "access", value: "canary-jwt", at: expect.any(Number) })
    expect(arena.captured()).toEqual({ kind: "cookie", value: "base64-canary", at: expect.any(Number) })
    expect(openVault({ providerId: "infinall", path }).captured().value).toBe("canary-jwt")
  })

  test("a later capture replaces the earlier one for the same provider", () => {
    const path = tmpPath("captured-replace.json")
    const vault = openVault({ providerId: "infinall", path })
    vault.capture({ kind: "refresh", value: "canary-first" })
    vault.capture({ kind: "refresh", value: "canary-second" })
    expect(vault.captured().value).toBe("canary-second")
  })

  test("forgetCaptured removes only that provider's capture", () => {
    const path = tmpPath("captured-forget.json")
    const infinall = openVault({ providerId: "infinall", path })
    const arena = openVault({ providerId: "arena", path })
    infinall.capture({ kind: "access", value: "canary-jwt" })
    arena.capture({ kind: "cookie", value: "base64-canary" })
    expect(infinall.forgetCaptured()).toBe(true)
    expect(infinall.captured()).toBeNull()
    expect(arena.captured().value).toBe("base64-canary")
    expect(infinall.forgetCaptured()).toBe(false)
  })

  test("an empty credential is not stored", () => {
    const path = tmpPath("captured-empty.json")
    const vault = openVault({ providerId: "infinall", path })
    expect(vault.capture({ kind: "access", value: "" })).toBe(false)
    expect(vault.capture(null)).toBe(false)
    expect(vault.captured()).toBeNull()
  })
})

describe("vault: v1 -> v2 migration", () => {
  test("a v1 store keeps its rotated entries and gains the captured namespace", () => {
    const path = tmpPath("v1.json")
    const original = "canary-original"
    const rotated = "canary-rotated"
    // A v1 store, as written by 2.3.0: version 1, entries only.
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: { [keyFor("infinall", original)]: { value: rotated, at: 123 } }
      })
    )
    const vault = openVault({ providerId: "infinall", path })
    // The rotated entry survives the read.
    expect(vault.get(original)).toBe(rotated)
    // The captured namespace starts empty.
    expect(vault.captured()).toBeNull()
    // The next write upgrades the file to v2, entries intact.
    vault.capture({ kind: "access", value: "canary-jwt" })
    const stored = JSON.parse(readFileSync(path, "utf8"))
    expect(stored.version).toBe(2)
    expect(stored.entries[keyFor("infinall", original)]).toEqual({ value: rotated, at: 123 })
    expect(stored.captured.infinall.value).toBe("canary-jwt")
    // And the upgraded store still reads back both.
    expect(openVault({ providerId: "infinall", path }).get(original)).toBe(rotated)
    expect(openVault({ providerId: "infinall", path }).captured().value).toBe("canary-jwt")
  })

  test("a corrupt store still degrades to empty, at the current version", () => {
    const path = tmpPath("corrupt.json")
    writeFileSync(path, "not json at all")
    const vault = openVault({ providerId: "infinall", path })
    expect(vault.get("anything")).toBe("")
    expect(vault.captured()).toBeNull()
    expect(vault.capture({ kind: "access", value: "canary-jwt" })).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(2)
  })

  test("rotated entries still cap at 64 after the migration", () => {
    const path = tmpPath("v1-cap.json")
    const entries = {}
    for (let i = 0; i < 70; i += 1) {
      entries[keyFor("infinall", `original-${i}`)] = { value: `rotated-${i}`, at: i }
    }
    writeFileSync(path, JSON.stringify({ version: 1, entries }))
    const vault = openVault({ providerId: "infinall", path })
    vault.set("original-new", "rotated-new")
    const stored = JSON.parse(readFileSync(path, "utf8"))
    expect(Object.keys(stored.entries).length).toBe(64)
    expect(stored.version).toBe(2)
  })
})
