// Local agent adapter over the same browser runtime. No second transport.
import { mkdir, writeFile, rename, unlink, open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { configFile, optionsForSite } from "./config.mjs"
import { validProfileId } from "./profiles.mjs"
import { readBoundedLocalText } from "./local-text.mjs"
import { BrowserRuntime } from "./runtime.mjs"
import { SITES, siteById, selectorMap, requireChatMapping } from "./sites.mjs"
import { digest, validConversationKey } from "./conversations.mjs"

export const MAX_HARNESS_CALLS = 32
export function connectionsFile() { return join(dirname(configFile()), "connections.json") }
function checkedConnections(connections) {
  if (!connections || typeof connections !== "object" || Array.isArray(connections)) throw new Error("BROWSER_CONNECTIONS_INVALID")
  const result = Object.create(null)
  for (const [site, profile] of Object.entries(connections)) {
    siteById(site)
    if (!validProfileId(profile)) throw new Error("BROWSER_CONNECTIONS_INVALID")
    result[site] = profile
  }
  return Object.freeze(result)
}
export function readHarnessConnections(file = connectionsFile()) {
  const text = readBoundedLocalText(file, 32_768, { unreadable: "BROWSER_CONNECTIONS_UNREADABLE", tooLarge: "BROWSER_CONNECTIONS_INVALID" })
  if (text === null) return checkedConnections({})
  let data
  try { data = JSON.parse(text) } catch { throw new Error("BROWSER_CONNECTIONS_INVALID") }
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 1 || !Object.hasOwn(data, "connections")) throw new Error("BROWSER_CONNECTIONS_INVALID")
  return checkedConnections(data.connections)
}
export async function rememberConnection(site, profile, file = connectionsFile()) {
  checkedConnections({ [site]: profile })
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  let lock
  try { lock = await open(`${file}.lock`, "wx", 0o600) }
  catch { throw new Error("BROWSER_CONNECTIONS_BUSY") }
  try {
    const connections = { ...readHarnessConnections(file), [site]: profile }
    await writeFile(temporary, JSON.stringify({ connections }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    await rename(temporary, file)
  } finally {
    await unlink(temporary).catch(() => {})
    await lock.close()
    await unlink(`${file}.lock`).catch(() => {})
  }
}
function agentScope(agent) {
  if (typeof agent !== "string" || !agent.trim() || agent.length > 256) throw new Error("BROWSER_INVALID_CONVERSATION")
  return digest(agent.trim())
}
function fields(input, allowed) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key))) throw new Error("INVALID_MESSAGES")
}
export class BrowserHarness {
  constructor({ connections = readHarnessConnections(), runtimeFactory = (site) => new BrowserRuntime(site, optionsForSite(site)) } = {}) {
    this.connections = checkedConnections(connections)
    this.runtimeFactory = runtimeFactory
    this.runtimes = new Map()
    this.closed = false
    this.pending = 0
  }
  listSites() {
    return SITES.map((site) => {
      let mappingReady = false
      try { requireChatMapping(selectorMap(site, optionsForSite(site.id).selectors)); mappingReady = true } catch {}
      return { id: site.id, name: site.label, connectionConfigured: Object.hasOwn(this.connections, site.id), mappingReady, liveChatVerified: false }
    })
  }
  connection(site) {
    if (this.closed) throw new Error("BROWSER_RUNTIME_CLOSED")
    siteById(site)
    const profile = this.connections[site]
    if (!profile) throw new Error("BROWSER_LOGIN_REQUIRED")
    if (!this.runtimes.has(site)) this.runtimes.set(site, this.runtimeFactory(site))
    return { runtime: this.runtimes.get(site), profile }
  }
  async run(operation) {
    if (this.closed) throw new Error("BROWSER_RUNTIME_CLOSED")
    if (this.pending >= MAX_HARNESS_CALLS) throw new Error("BROWSER_SESSION_CAPACITY")
    this.pending++
    try { return await operation() } finally { this.pending-- }
  }
  async models(input, signal) {
    fields(input, ["site"])
    signal?.throwIfAborted()
    return this.run(async () => {
      const { runtime, profile } = this.connection(input.site)
      const models = await runtime.models(profile, signal)
      signal?.throwIfAborted()
      return { site: input.site, models: [...models.values()].map(({ id, name }) => ({ id, name })), capabilities: { textOnly: true, nativeTools: false, nativeStreaming: false } }
    })
  }
  async chat(input, signal) {
    fields(input, ["site", "model", "messages", "conversationId", "agent"])
    if (!validConversationKey(input.conversationId)) throw new Error("BROWSER_INVALID_CONVERSATION")
    const agent = agentScope(input.agent)
    signal?.throwIfAborted()
    return this.run(() => {
      const { runtime, profile } = this.connection(input.site)
      return runtime.chatTurn(profile, { model: input.model, messages: input.messages }, signal, { key: input.conversationId, agent })
    })
  }
  async closeConversation(input, signal) {
    fields(input, ["site", "conversationId", "agent"])
    if (!validConversationKey(input.conversationId)) throw new Error("BROWSER_INVALID_CONVERSATION")
    const agent = agentScope(input.agent)
    signal?.throwIfAborted()
    return this.run(async () => {
      const { runtime, profile } = this.connection(input.site)
      return { closed: await runtime.closeConversation(profile, input.conversationId, agent, signal), message: "Only the local tab is closed; website history is not deleted." }
    })
  }
  dispose() {
    if (this.disposing) return this.disposing
    this.closed = true
    this.disposing = (async () => {
      await Promise.allSettled([...this.runtimes.values()].map((runtime) => runtime.dispose()))
      this.runtimes.clear()
    })()
    return this.disposing
  }
}
