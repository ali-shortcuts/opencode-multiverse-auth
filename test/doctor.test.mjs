// test/doctor.test.mjs
//
// The doctor is a diagnostic that must never leak a credential and must be
// testable without the network. Every test below injects fake dependencies
// (fetch, DNS, fs) and asserts the report shape and the redaction rules.

import { describe, expect, test } from "bun:test"
import { readFileSync as realRead } from "node:fs"
import { runDoctor, maskPath, formatReport } from "../src/doctor.mjs"

const CANARY = "canary-secret-0123456789abcdef"
const PKG = JSON.parse(realRead(new URL("../package.json", import.meta.url), "utf8"))

function stubFetch(routes) {
  return async (url, init) => {
    const u = new URL(String(url))
    const route = routes[u.hostname] || routes.default
    const status = typeof route === "number" ? route : route?.status || 200
    const type = route?.type || "text/html"
    // The body deliberately carries a canary: the doctor must never read
    // or repeat a body, so it must not appear in the report.
    return new Response(`body with ${CANARY} in it`, {
      status,
      headers: { "content-type": type }
    })
  }
}

const stubDns = async (host) => ({ address: "93.184.216.34", family: 4 })

function stubFs({ vaultExists = false, vaultMode = 0o600 } = {}) {
  return {
    readFileSync: (path, enc) => {
      const text = String(path)
      if (text.endsWith("package.json")) return JSON.stringify(PKG)
      if (text.endsWith("plugin-options.json")) return JSON.stringify({ debug: false })
      return realRead(path, enc)
    },
    existsSync: () => vaultExists,
    statSync: () => ({ mode: 0o100000 + vaultMode })
  }
}

describe("doctor: the report shape", () => {
  test("a full run returns the JSON schema", async () => {
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: stubDns,
      fs: stubFs()
    })
    expect(report.ok).toBe(true)
    expect(report.version).toBe(PKG.version)
    expect(typeof report.runtime).toBe("string")
    expect(typeof report.durationMs).toBe("number")
    expect(Array.isArray(report.checks)).toBe(true)
    for (const c of report.checks) {
      expect(typeof c.id).toBe("string")
      expect(typeof c.name).toBe("string")
      expect(typeof c.ok).toBe("boolean")
      expect(typeof c.detail).toBe("string")
    }
    const ids = report.checks.map((c) => c.id)
    for (const needed of ["version", "node", "os", "entries", "config", "vault", "contract", "models", "live-auth"]) {
      expect(ids).toContain(needed)
    }
  })

  test("the human-readable format lists every check", async () => {
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: stubDns,
      fs: stubFs()
    })
    const text = formatReport(report)
    expect(text).toContain("doctor: pass")
    expect(text).toContain(PKG.version)
    for (const c of report.checks) expect(text).toContain(c.name)
  })
})

describe("doctor: it never leaks a credential", () => {
  test("a canary in an upstream body never reaches the report", async () => {
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: stubDns,
      fs: stubFs()
    })
    expect(JSON.stringify(report)).not.toContain(CANARY)
    expect(formatReport(report)).not.toContain(CANARY)
  })

  test("a canary in a 401 auth probe never reaches the report", async () => {
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 401 }),
      dnsLookup: stubDns,
      fs: stubFs(),
      auth: true
    })
    const live = report.checks.find((c) => c.id === "live-auth")
    expect(live.detail).toContain("auth required (HTTP 401)")
    expect(live.detail).toContain("no credential was sent")
    expect(JSON.stringify(report)).not.toContain(CANARY)
  })

  test("live auth is skipped by default and says so", async () => {
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: stubDns,
      fs: stubFs()
    })
    const live = report.checks.find((c) => c.id === "live-auth")
    expect(live.ok).toBe(true)
    expect(live.detail).toContain("skipped")
  })

  test("paths are masked unless verbose", () => {
    const home = process.env.HOME || ""
    if (!home) return
    expect(maskPath(`${home}/.config/x`)).toBe("~/.config/x")
    expect(maskPath(`${home}/.config/x`, { verbose: true })).toBe(`${home}/.config/x`)
  })
})

describe("doctor: failure modes are honest", () => {
  test("a DNS failure is reported, not hidden", async () => {
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: async () => {
        throw new Error("ENOTFOUND")
      },
      fs: stubFs()
    })
    const dns = report.checks.filter((c) => c.id.startsWith("dns-"))
    expect(dns.length).toBe(2)
    expect(dns.every((c) => c.ok === false)).toBe(true)
    expect(report.ok).toBe(false)
  })

  test("an unreachable upstream is reported with no body", async () => {
    const report = await runDoctor({
      fetchImpl: async () => {
        throw new Error("fetch failed")
      },
      dnsLookup: stubDns,
      fs: stubFs()
    })
    const tls = report.checks.filter((c) => c.id.startsWith("tls-"))
    expect(tls.every((c) => c.ok === false)).toBe(true)
    expect(tls.every((c) => c.detail === "unreachable")).toBe(true)
  })

  test("a vault with loose permissions fails the vault check", async () => {
    // Unix permission bits have no meaning on Windows: the doctor
    // deliberately treats any mode as OK there (src/doctor.mjs), so this
    // check cannot fail on win32. Same guard as vault.test.mjs.
    if (process.platform === "win32") return
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: stubDns,
      fs: stubFs({ vaultExists: true, vaultMode: 0o644 })
    })
    const vault = report.checks.find((c) => c.id === "vault")
    expect(vault.ok).toBe(false)
    expect(vault.detail).toContain("expected 600")
  })

  test("a vault that does not exist yet is not a failure", async () => {
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: stubDns,
      fs: stubFs({ vaultExists: false })
    })
    const vault = report.checks.find((c) => c.id === "vault")
    expect(vault.ok).toBe(true)
    expect(vault.detail).toContain("not created yet")
  })

  test("a version mismatch fails the version check", async () => {
    const badFs = stubFs()
    const orig = badFs.readFileSync
    badFs.readFileSync = (path, enc) => {
      if (String(path).endsWith("package.json")) {
        return JSON.stringify({ ...PKG, version: "9.9.9" })
      }
      return orig(path, enc)
    }
    const report = await runDoctor({
      fetchImpl: stubFetch({ default: 200 }),
      dnsLookup: stubDns,
      fs: badFs
    })
    const version = report.checks.find((c) => c.id === "version")
    expect(version.ok).toBe(false)
    expect(report.ok).toBe(false)
  })
})
