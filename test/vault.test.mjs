// test/vault.test.mjs
//
// Both lanes sit behind rotating refresh tokens. Infinall returns a new
// refresh_token cookie on /auth/refresh; Supabase returns a new refresh_token
// in the grant. Minting the new one kills the old one.
//
// The plugin keeps the rotated value in account.state, which dies with the
// process. auth.json still holds whatever the user pasted — now dead. So the
// next start fails with "sign in again" for a session that was perfectly
// healthy, and the user has to paste a new cookie.
//
// These tests pin the fix: the rotated value is written to a small 0600 store
// keyed by the original credential, and a later process picks it up.

import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { openVault, keyFor, defaultVaultPath, resolveCredential } from "../src/core/vault.mjs"

const tmpVault = () => join(mkdtempSync(join(tmpdir(), "vault-test-")), "rotated.json")

describe("vault: rotated refresh tokens survive a restart", () => {
  test("a token written by one process is readable by the next", () => {
    const path = tmpVault()
    const pasted = "pasted-refresh-token"

    // process 1: the site rotates, the plugin stores the new value
    openVault({ path, providerId: "infinall" }).set(pasted, "rotated-token-1")

    // process 2: a fresh vault object, as a restart would build
    const later = openVault({ path, providerId: "infinall" })
    expect(later.get(pasted)).toBe("rotated-token-1")
    expect(resolveCredential(later, pasted)).toBe("rotated-token-1")
  })

  test("an unknown credential resolves to itself, never to another account's token", () => {
    const path = tmpVault()
    const vault = openVault({ path, providerId: "infinall" })
    vault.set("account-a", "rotated-a")
    expect(resolveCredential(vault, "account-b")).toBe("account-b")
    expect(vault.get("account-b")).toBe("")
  })

  test("a second rotation replaces the first", () => {
    const path = tmpVault()
    const vault = openVault({ path, providerId: "infinall" })
    vault.set("pasted", "rot-1")
    vault.set("pasted", "rot-2")
    expect(openVault({ path, providerId: "infinall" }).get("pasted")).toBe("rot-2")
  })

  test("providers do not read each other's entries", () => {
    const path = tmpVault()
    openVault({ path, providerId: "infinall" }).set("same-value", "infinall-token")
    const arena = openVault({ path, providerId: "arena" })
    expect(arena.get("same-value")).toBe("")
  })

  test("forget removes an entry and leaves the others", () => {
    const path = tmpVault()
    const vault = openVault({ path, providerId: "infinall" })
    vault.set("a", "ta")
    vault.set("b", "tb")
    expect(vault.forget("a")).toBe(true)
    const later = openVault({ path, providerId: "infinall" })
    expect(later.get("a")).toBe("")
    expect(later.get("b")).toBe("tb")
  })

  test("storing the value that is already there is a no-op", () => {
    const path = tmpVault()
    const vault = openVault({ path, providerId: "infinall" })
    expect(vault.set("a", "a")).toBe(false)
  })
})

describe("vault: on-disk hygiene", () => {
  test("the store is 0600 on unix", () => {
    if (process.platform === "win32") return
    const path = tmpVault()
    openVault({ path, providerId: "infinall" }).set("a", "rot")
    const mode = statSync(path).mode & 0o777
    expect(mode.toString(8)).toBe("600")
  })

  test("the store never contains the credential it is keyed by", () => {
    const path = tmpVault()
    const pasted = "refresh_token=super-secret-pasted-value"
    openVault({ path, providerId: "infinall" }).set(pasted, "rotated-value")
    const raw = readFileSync(path, "utf8")
    // The key is a hash, not the credential.
    expect(raw).not.toContain("super-secret-pasted-value")
    expect(raw).toContain(keyFor("infinall", pasted))
  })

  test("it is written atomically — no temp file is left behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "vault-test-"))
    const path = join(dir, "rotated.json")
    openVault({ path, providerId: "infinall" }).set("a", "rot")
    const { readdirSync } = require("node:fs")
    const leftovers = readdirSync(dir).filter((f) => f.endsWith(".tmp"))
    expect(leftovers).toEqual([])
  })

  test("a corrupt store degrades to empty instead of throwing", () => {
    const path = tmpVault()
    writeFileSync(path, "{ this is not json")
    const vault = openVault({ path, providerId: "infinall" })
    expect(vault.get("anything")).toBe("")
    expect(vault.set("a", "b")).toBe(true)
    expect(openVault({ path, providerId: "infinall" }).get("a")).toBe("b")
  })

  test("an unwritable location fails without taking the session down", () => {
    // A path under a *file* cannot be created as a directory on any platform.
    // "/proc/nope" was a Linux assumption: Windows happily creates it.
    const dir = mkdtempSync(join(tmpdir(), "vault-test-"))
    const blocker = join(dir, "not-a-dir")
    writeFileSync(blocker, "x")
    const vault = openVault({ path: join(blocker, "rotated.json"), providerId: "infinall" })

    expect(() => vault.set("a", "b")).not.toThrow()
    expect(vault.set("a", "b")).toBe(false)
    expect(vault.get("a")).toBe("")
  })

  test("the entry list is bounded", () => {
    const path = tmpVault()
    const vault = openVault({ path, providerId: "infinall" })
    for (let i = 0; i < 80; i++) vault.set(`cred-${i}`, `rot-${i}`)
    const store = JSON.parse(readFileSync(path, "utf8"))
    expect(Object.keys(store.entries).length).toBe(64)
    // the newest survive, the oldest are evicted
    expect(vault.get("cred-79")).toBe("rot-79")
    expect(vault.get("cred-0")).toBe("")
  })
})

describe("vault: location", () => {
  test("MAGPIE_MULTIVERSE_VAULT overrides the path", () => {
    expect(defaultVaultPath({ MAGPIE_MULTIVERSE_VAULT: "/tmp/x.json" })).toBe("/tmp/x.json")
  })

  test("the default path is per-user and platform-shaped", () => {
    const p = defaultVaultPath({ HOME: "/home/someone" })
    expect(p).toContain("opencode-multiverse-auth")
    expect(p.endsWith("rotated.json")).toBe(true)
    expect(p).not.toContain("repo")
  })

  test("macOS has no vault location (Windows-only)", () => {
    expect(() => defaultVaultPath({}, "darwin")).toThrow(/Windows only/)
  })

  test("Windows uses %APPDATA%", () => {
    const p = defaultVaultPath({ APPDATA: "C:\\Users\\someone\\AppData\\Roaming" }, "win32")
    expect(p).toContain("AppData")
    expect(p).toContain("opencode-multiverse-auth")
    expect(p.endsWith("rotated.json")).toBe(true)
  })
})
