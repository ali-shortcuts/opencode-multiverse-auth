import { test, expect } from "bun:test"
import { mkdtemp, readFile, writeFile, stat, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { BrowserHarness, readHarnessConnections, rememberConnection } from "../../src/browser/harness.mjs"
import { newProfileId } from "../../src/browser/profiles.mjs"
import { digest } from "../../src/browser/conversations.mjs"
import { BrowserRuntime } from "../../src/browser/runtime.mjs"

const message = [{ role: "user", content: "fixture question" }]
test("connection references are site-scoped UUIDs, merged atomically without storing credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "multiverse-connections-"))
  const file = join(root, "connections.json")
  try {
    expect(Object.keys(readHarnessConnections(file))).toEqual([])
    const a = newProfileId(), b = newProfileId()
    await rememberConnection("gemma", a, file)
    await rememberConnection("duckai", b, file)
    expect({ ...readHarnessConnections(file) }).toEqual({ gemma: a, duckai: b })
    expect(Object.keys(JSON.parse(await readFile(file, "utf8")))).toEqual(["connections"])
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600)
    await expect(rememberConnection("gemma", "not-a-profile", file)).rejects.toThrow("BROWSER_CONNECTIONS_INVALID")
    expect(readHarnessConnections(file).gemma).toBe(a)
    await writeFile(file, JSON.stringify({ connections: { gemma: a }, cookies: "private-value" }))
    expect(() => readHarnessConnections(file)).toThrow("BROWSER_CONNECTIONS_INVALID")
    await expect(rememberConnection("duckai", b, file)).rejects.toThrow("BROWSER_CONNECTIONS_INVALID")
    expect(await readFile(file, "utf8")).toContain("private-value") // invalid existing data is not overwritten
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("unknown sites, non-UUID profiles and malformed connection files are refused", async () => {
  expect(() => new BrowserHarness({ connections: { openrouter: newProfileId() } })).toThrow("UNKNOWN_SITE")
  expect(() => new BrowserHarness({ connections: { gemma: "https://private.test/token" } })).toThrow("BROWSER_CONNECTIONS_INVALID")
  const root = await mkdtemp(join(tmpdir(), "multiverse-connections-invalid-"))
  const file = join(root, "connections.json")
  try {
    for (const text of ["broken", "[]", "null", "{}", "x".repeat(32_769)]) {
      await writeFile(file, text)
      expect(() => readHarnessConnections(file)).toThrow("BROWSER_CONNECTIONS_INVALID")
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("harness is lazy, routes fixed profiles and hashes stable agent scopes without adding a transport", async () => {
  const calls = [], created = [], disposed = []
  const profile = newProfileId()
  const harness = new BrowserHarness({ connections: { gemma: profile }, runtimeFactory: (site) => {
    created.push(site)
    return {
      models: async (p, signal) => { calls.push(["models", p, signal]); return new Map([["ui-real", { id: "ui-real", name: "Observed UI choice", value: "private-ui-value" }]]) },
      chatTurn: async (p, request, signal, scope) => { calls.push(["chat", p, request, signal, scope]); return { text: "fixture answer", conversationId: "conv-fixture", cached: false } },
      closeConversation: async (p, key, agent) => { calls.push(["close", p, key, agent]); return true },
      dispose: async () => { disposed.push(site) }
    }
  } })
  expect(created).toEqual([])
  expect(harness.listSites()).toHaveLength(7)
  expect(harness.listSites().every((site) => site.liveChatVerified === false)).toBe(true)
  const controller = new AbortController()
  const models = await harness.models({ site: "gemma" }, controller.signal)
  expect(models.models).toEqual([{ id: "ui-real", name: "Observed UI choice" }])
  expect(JSON.stringify(models)).not.toContain("private-ui-value")
  const input = { site: "gemma", model: "ui-real", messages: message, conversationId: "agent-session", agent: "planner" }
  await harness.chat(input, controller.signal)
  await harness.chat({ ...input, agent: "reviewer" })
  expect(calls[1][4]).toEqual({ key: "agent-session", agent: digest("planner") })
  expect(calls[2][4].agent).not.toBe(calls[1][4].agent)
  expect(calls[1][1]).toBe(profile)
  expect(calls[1][3]).toBe(controller.signal)
  expect((await harness.closeConversation({ site: "gemma", conversationId: "conv-fixture", agent: "planner" })).closed).toBe(true)
  expect(calls.at(-1)).toEqual(["close", profile, "conv-fixture", digest("planner")])
  expect(created).toEqual(["gemma"])
  await harness.dispose()
  await harness.dispose()
  expect(disposed).toEqual(["gemma"])
  await expect(harness.models({ site: "gemma" })).rejects.toThrow("BROWSER_RUNTIME_CLOSED")
})

test("invalid agent identities, unconfigured sites, extra transport options and pre-abort never call a runtime", async () => {
  let created = 0
  const harness = new BrowserHarness({ connections: { gemma: newProfileId() }, runtimeFactory: () => { created++; throw new Error("must-not-create") } })
  const input = { site: "gemma", model: "ui-real", messages: message, conversationId: "session", agent: "planner" }
  try {
    await expect(harness.models({ site: "duckai" })).rejects.toThrow("BROWSER_LOGIN_REQUIRED")
    for (const agent of [undefined, "", " ", "x".repeat(257)]) await expect(harness.chat({ ...input, agent })).rejects.toThrow("BROWSER_INVALID_CONVERSATION")
    await expect(harness.chat({ ...input, conversationId: "https://private.test/chat" })).rejects.toThrow("BROWSER_INVALID_CONVERSATION")
    await expect(harness.chat({ ...input, apiKey: "forbidden" })).rejects.toThrow("INVALID_MESSAGES")
    await expect(harness.models({ site: "gemma", endpoint: "forbidden" })).rejects.toThrow("INVALID_MESSAGES")
    const controller = new AbortController(); controller.abort()
    await expect(harness.chat(input, controller.signal)).rejects.toHaveProperty("name", "AbortError")
    expect(created).toBe(0)
  } finally { await harness.dispose() }
})

test("a missing saved profile is not silently recreated as a guest session", async () => {
  const root = await mkdtemp(join(tmpdir(), "multiverse-missing-profile-"))
  const previous = process.env.MULTIVERSE_BROWSER_DIR
  process.env.MULTIVERSE_BROWSER_DIR = root
  const runtime = new BrowserRuntime("gemma")
  const profile = newProfileId()
  try {
    await expect(runtime.context(profile)).rejects.toThrow("BROWSER_PROFILE_UNAVAILABLE")
    await expect(stat(join(root, "gemma", profile))).rejects.toThrow()
  } finally {
    await runtime.dispose()
    if (previous === undefined) delete process.env.MULTIVERSE_BROWSER_DIR
    else process.env.MULTIVERSE_BROWSER_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})

test("parallel agent calls are bounded before adding more work to profile queues", async () => {
  const { MAX_HARNESS_CALLS } = await import("../../src/browser/harness.mjs")
  let finish, calls = 0
  const gate = new Promise((resolve) => { finish = resolve })
  const harness = new BrowserHarness({ connections: { gemma: newProfileId() }, runtimeFactory: () => ({
    chatTurn: async () => { calls++; await gate; return { text: "fixture", conversationId: "conv-fixture", cached: false } },
    dispose: async () => {}
  }) })
  const input = { site: "gemma", model: "ui-fixture", messages: message, conversationId: "bounded-session", agent: "planner" }
  const pending = Array.from({ length: MAX_HARNESS_CALLS }, () => harness.chat(input))
  try {
    await expect(harness.chat(input)).rejects.toThrow("BROWSER_SESSION_CAPACITY")
    expect(calls).toBe(MAX_HARNESS_CALLS)
    finish()
    await Promise.all(pending)
    expect((await harness.chat(input)).text).toBe("fixture")
  } finally { finish(); await Promise.allSettled(pending); await harness.dispose() }
})

test("a concurrent connection writer is rejected without overwriting another connection", async () => {
  const root = await mkdtemp(join(tmpdir(), "multiverse-connection-lock-"))
  const file = join(root, "connections.json")
  try {
    const profile = newProfileId()
    await rememberConnection("gemma", profile, file)
    await writeFile(`${file}.lock`, "fixture")
    await expect(rememberConnection("duckai", newProfileId(), file)).rejects.toThrow("BROWSER_CONNECTIONS_BUSY")
    expect({ ...readHarnessConnections(file) }).toEqual({ gemma: profile })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("all seven harness site identities route only to their configured profile", async () => {
  const sites = ["duckai", "g4f", "askai", "t3-chat", "gemma", "infinall", "arena"]
  const connections = Object.fromEntries(sites.map((site) => [site, newProfileId()]))
  const seen = []
  const harness = new BrowserHarness({ connections, runtimeFactory: (site) => ({ models: async (profile) => { seen.push([site, profile]); return new Map() }, dispose: async () => {} }) })
  try {
    for (const site of sites) await harness.models({ site })
    expect(seen).toEqual(sites.map((site) => [site, connections[site]]))
    expect(new Set(seen.map(([, profile]) => profile)).size).toBe(7)
  } finally { await harness.dispose() }
})

test("simultaneous harness shutdown callers await the same cleanup instead of returning early", async () => {
  let release, calls = 0, complete = false
  const gate = new Promise((resolve) => { release = resolve })
  const harness = new BrowserHarness({ connections: { gemma: newProfileId() }, runtimeFactory: () => ({
    models: async () => new Map(), dispose: async () => { calls++; await gate; complete = true }
  }) })
  await harness.models({ site: "gemma" })
  const first = harness.dispose()
  const second = harness.dispose()
  expect(first).toBe(second)
  expect(complete).toBe(false)
  release()
  await second
  expect(complete).toBe(true)
  expect(calls).toBe(1)
})
