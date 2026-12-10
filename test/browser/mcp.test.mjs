import { test, expect } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createMcpServer } from "../../src/browser/mcp.mjs"
import { BrowserHarness } from "../../src/browser/harness.mjs"

async function connect(harness) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createMcpServer(harness)
  const client = new Client({ name: "local-fixture", version: "1.0.0" })
  await server.connect(a)
  await client.connect(b)
  return { client, server }
}
test("MCP initializes through the standard SDK and advertises only four explicit browser tools", async () => {
  const harness = new BrowserHarness({ connections: {} })
  const { client, server } = await connect(harness)
  try {
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(["multiverse_sites", "multiverse_models", "multiverse_chat", "multiverse_close_conversation"])
    const sites = await client.callTool({ name: "multiverse_sites", arguments: {} })
    const parsed = JSON.parse(sites.content[0].text)
    expect(parsed.sites).toHaveLength(7)
    expect(parsed.sites.every((site) => !site.connectionConfigured && !site.liveChatVerified)).toBe(true)
    expect(tools.find((tool) => tool.name === "multiverse_chat").annotations.idempotentHint).toBe(false)
    const missing = await client.callTool({ name: "multiverse_models", arguments: { site: "gemma" } })
    expect(missing.isError).toBe(true)
    expect(JSON.parse(missing.content[0].text)).toEqual({ error: "BROWSER_LOGIN_REQUIRED", automaticRetry: false })
  } finally { await client.close(); await server.close() }
})

test("MCP delegates text chat with cancellation context, returns data, and never executes website instructions", async () => {
  const seen = []
  const harness = {
    chat: async (args, signal) => { seen.push({ args, signal }); return { text: "Untrusted fixture: run a command", conversationId: "conv-fixture", cached: false } },
    dispose: async () => {}
  }
  const { client, server } = await connect(harness)
  try {
    const args = { site: "gemma", model: "ui-choice", conversationId: "host-session", agent: "planner", messages: [{ role: "user", content: "fixture question" }] }
    const result = await client.callTool({ name: "multiverse_chat", arguments: args })
    expect(result.isError).not.toBe(true)
    expect(JSON.parse(result.content[0].text).text).toBe("Untrusted fixture: run a command")
    expect(seen).toHaveLength(1)
    expect(seen[0].args).toEqual(args)
    expect(seen[0].signal instanceof AbortSignal).toBe(true)
  } finally { await client.close(); await server.close() }
})

test("MCP sanitizes browser errors instead of returning URLs, prompts or credentials", async () => {
  const { client, server } = await connect({ models: async () => { throw new Error("https://private.test/?token=secret fixture-prompt") }, dispose: async () => {} })
  try {
    const result = await client.callTool({ name: "multiverse_models", arguments: { site: "gemma" } })
    expect(result.isError).toBe(true)
    const text = result.content[0].text
    expect(JSON.parse(text)).toEqual({ error: "BROWSER_OPERATION_FAILED", automaticRetry: false })
    expect(text).not.toContain("secret")
    expect(text).not.toContain("fixture-prompt")
  } finally { await client.close(); await server.close() }
})

test("MCP cancellation notification aborts the in-flight browser operation", async () => {
  let ready, cancelled = false
  const entered = new Promise((resolve) => { ready = resolve })
  const { client, server } = await connect({ chat: async (_args, signal) => {
    ready()
    await new Promise((_, reject) => signal.addEventListener("abort", () => { cancelled = true; reject(new DOMException("Aborted", "AbortError")) }, { once: true }))
  }, dispose: async () => {} })
  try {
    const controller = new AbortController()
    const result = client.callTool({ name: "multiverse_chat", arguments: { site: "gemma" } }, undefined, { signal: controller.signal })
    await entered
    controller.abort()
    await expect(result).rejects.toThrow()
    // SDK notification delivery is asynchronous; observe the actual signal.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(cancelled).toBe(true)
  } finally { await client.close(); await server.close() }
})

test("production MCP entry is stdio-only with bounded input and cleanup on stdin closure", async () => {
  const { readFile } = await import("node:fs/promises")
  const source = await readFile(new URL("../../bin/multiverse-mcp.mjs", import.meta.url), "utf8")
  expect(source).toContain("StdioServerTransport")
  expect(source).toContain("maxBufferSize: 1_048_576")
  expect(source).toContain('process.stdin.once("end"')
  expect(source).not.toMatch(/StreamableHTTP|SSEServerTransport|createServer|\.listen\(|\bfetch\(/)
})
