#!/usr/bin/env node
// Protocol output only on stdout. No HTTP listener or upstream API transport.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { createMcpServer } from "../src/browser/mcp.mjs"
import { BrowserHarness } from "../src/browser/harness.mjs"

let harness, server, closing
const close = () => (closing ??= (async () => {
  await server?.close().catch(() => {})
  await harness?.dispose()
})())
try {
  harness = new BrowserHarness()
  server = createMcpServer(harness)
  process.once("SIGINT", () => { void close() })
  process.once("SIGTERM", () => { void close() })
  process.stdin.once("end", () => { void close() })
  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 1_048_576 }))
} catch {
  console.error("MCP_START_FAILED: check local browser configuration and connection references. No credential or raw error is shown.")
  await close()
  process.exitCode = 1
}
