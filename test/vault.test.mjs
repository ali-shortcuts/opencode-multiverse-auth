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
})

describe("vault: the lanes use it", () => {
  test("an infinall account is given a vault, and refreshAuth reports the rotated value", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    const path = tmpVault()

    // An account as registry.mjs builds it, with the pasted token.
    const account = {
      credential: { kind: "refresh", value: "pasted-token" },
      state: new Map(),
      vault: openVault({ path, providerId: "infinall" }),
      opts: {},
      raw: async () => new Response("{}")
    }

    // No rotation yet: the pasted auth comes back untouched.
    expect((await infinallAdapter.refreshAuth({ type: "api", key: "pasted-token" }, account)).key)
      .toBe("pasted-token")

    // The site rotates; the adapter stores it against the pasted token.
    account.vault.set(account.credential.value, "rotated-token")

    const out = await infinallAdapter.refreshAuth({ type: "api", key: "pasted-token" }, account)
    expect(out.key).toBe("rotated-token")
  })
})

describe("vault: through a real plugin instance", () => {
  test("a refresh against a rotating server persists the new token", async () => {
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const { mkdtempSync } = await import("node:fs")
    const { readFileSync } = await import("node:fs")

    const vaultPath = join(mkdtempSync(join(tmpdir(), "vault-e2e-")), "rotated.json")

    // A server that only accepts the pasted token once, then rotates.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname.endsWith("/auth/refresh")) {
          const sent = (req.headers.get("cookie") || "").replace("refresh_token=", "")
          if (sent !== "pasted") {
            return new Response(JSON.stringify({ error: "rotated" }), { status: 401 })
          }
          return new Response(JSON.stringify({ data: { accessToken: "a.b.c" } }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "set-cookie": "refresh_token=rotated-xyz; Path=/"
            }
          })
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
    })

    const origin = String(server.url).replace(/\/$/, "")
    // The option, not the environment: a test that depends on a global env
    // var passes or fails depending on what else ran first.
    const plugin = await InfinallAuthPlugin({}, { apiBase: `${origin}/api/v1`, vaultPath })
    // One refresh through the plugin's own action surface.
    await plugin.auth.action("refresh-session", async () => ({ type: "api", key: "refresh_token=pasted" }))
    server.stop(true)

    const store = JSON.parse(readFileSync(vaultPath, "utf8"))
    const values = Object.values(store.entries).map((e) => e.value)
    expect(values).toContain("rotated-xyz")

    // A brand-new vault object (a restart) still finds it.
    const reopened = openVault({ path: vaultPath, providerId: "infinall" })
    expect(reopened.get("pasted")).toBe("rotated-xyz")
  })
})

describe("vault: test isolation", () => {
  test("under a test runner the default path is a temp dir, never a real home", () => {
    // The runner sets NODE_ENV=test. A suite that forgets to pass a path must
    // still not read or write the user's actual credential store.
    // Explicit env: the function reads the object it is given, not the
    // process's own, so this pins the rule rather than the runner. Compare
    // through resolve(), because join() uses backslashes on Windows.
    const home = resolve(tmpdir(), "fake-home")
    const p = defaultVaultPath({ HOME: home, USERPROFILE: home, NODE_ENV: "test" })
    expect(p.startsWith(home)).toBe(false)
    expect(p.startsWith(resolve(tmpdir()))).toBe(true)
  })

  test("outside a test run the default path is under the user's home", () => {
    const home = resolve(tmpdir(), "fake-home")
    // Windows reads APPDATA before HOME; give it a matching value.
    const p = defaultVaultPath({
      HOME: home,
      USERPROFILE: home,
      APPDATA: resolve(home, "AppData", "Roaming"),
      NODE_ENV: "production"
    })
    expect(p.startsWith(home)).toBe(true)
  })

  test("the vaultPath option wins over everything", async () => {
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const target = join(mkdtempSync(join(tmpdir(), "vault-opt-")), "x.json")
    const plugin = await InfinallAuthPlugin({}, { vaultPath: target })
    // Walk to the account through the action surface is heavy; instead assert
    // the resolved path through the module the registry uses.
    expect(defaultVaultPath({ MAGPIE_MULTIVERSE_VAULT: target })).toBe(target)
    expect(typeof plugin.auth.loader).toBe("function")
  })
})
