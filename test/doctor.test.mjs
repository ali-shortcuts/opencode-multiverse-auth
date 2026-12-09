import { test, expect } from "bun:test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runDoctor, formatReport } from "../src/doctor.mjs"
import { readBrowserConfig, optionsForSite } from "../src/browser/config.mjs"

test("offline doctor reports unmapped sites honestly and never claims live success", async () => {
  const old = process.env.MULTIVERSE_CONFIG_DIR
  const dir = await mkdtemp(join(tmpdir(), "browser-config-"))
  process.env.MULTIVERSE_CONFIG_DIR = dir
  try {
    const report = await runDoctor()
    expect(report.ok).toBe(false)
    expect(report.sites).toHaveLength(7)
    expect(report.sites.every((site) => site.liveChatVerified === false)).toBe(true)
    expect(report.sites.find((site) => site.id === "g4f").mappingReady).toBe(true)
    expect(report.sites.find((site) => site.id === "gemma").mappingReady).toBe(true)
    expect(report.sites.filter((site) => site.mappingReady)).toHaveLength(2)
    expect(report.sites.find((site) => site.id === "duckai").mappingReady).toBe(false)
    expect(formatReport(report)).toContain("setup required")
    expect(JSON.stringify(report)).not.toContain("access_token")
  } finally {
    if (old === undefined) delete process.env.MULTIVERSE_CONFIG_DIR; else process.env.MULTIVERSE_CONFIG_DIR = old
    await rm(dir, { recursive: true, force: true })
  }
})
test("configuration rejects old APIs and unknown providers instead of silently enabling them", async () => {
  const old = process.env.MULTIVERSE_CONFIG_DIR
  const dir = await mkdtemp(join(tmpdir(), "browser-config-"))
  process.env.MULTIVERSE_CONFIG_DIR = dir
  try {
    expect(readBrowserConfig()).toEqual({ sites: {} })
    await writeFile(join(dir, "browser.json"), JSON.stringify({ sites: { openrouter: {} } }))
    expect(() => readBrowserConfig()).toThrow("UNKNOWN_SITE")
    await writeFile(join(dir, "browser.json"), JSON.stringify({ apiBase: "secret", sites: {} }))
    expect(() => readBrowserConfig()).toThrow("BROWSER_CONFIG_INVALID")
    await writeFile(join(dir, "browser.json"), "not-json")
    expect(() => readBrowserConfig()).toThrow("BROWSER_CONFIG_INVALID_JSON")
    expect((await runDoctor()).ok).toBe(false)
    await writeFile(join(dir, "browser.json"), JSON.stringify({ sites: { duckai: { channel: "msedge", selectors: { composer: "textarea" } } } }))
    expect(optionsForSite("duckai", { timeoutMs: 1000 }).channel).toBe("msedge")
    expect(optionsForSite("duckai", { selectors: { send: "#send" } }).selectors).toEqual({ composer: "textarea", send: "#send" })
  } finally {
    if (old === undefined) delete process.env.MULTIVERSE_CONFIG_DIR; else process.env.MULTIVERSE_CONFIG_DIR = old
    await rm(dir, { recursive: true, force: true })
  }
})
