import { createHash, randomUUID } from "node:crypto"

export const CONVERSATION_HEADER = "x-multiverse-conversation-id"
export const AGENT_HEADER = "x-multiverse-agent-scope"
export function validConversationKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(value)
}
export function conversationScope(headers, body = {}) {
  const fromHeader = headers.get(CONVERSATION_HEADER) ?? headers.get("x-opencode-session")
  const key = fromHeader ?? body.conversation_id
  const agent = headers.get(AGENT_HEADER) ?? ""
  if (key !== undefined && key !== null && !validConversationKey(key) || agent && !/^[a-f0-9]{64}$/.test(agent)) throw new Error("BROWSER_INVALID_CONVERSATION")
  if (fromHeader && body.conversation_id && fromHeader !== body.conversation_id) throw new Error("BROWSER_INVALID_CONVERSATION")
  return { key: key ?? null, agent }
}
export function digest(text) { return createHash("sha256").update(text).digest("hex") }
export function messageKeys(messages) {
  // Call transcriptOf first: it validates role, type, count and total size.
  return messages.map((message) => digest(JSON.stringify([message.role,
    typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join("\n")
  ])))
}
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i])

// One pool per site/account. Only hashes + last answer stay in memory; no
// transcript, private URL or mapping to a website chat ID is written to disk.
export class ConversationPool {
  constructor({ maximum = 8, idleMs = 20 * 60_000, clock = Date.now } = {}) {
    this.maximum = maximum
    this.idleMs = idleMs
    this.clock = clock
    this.entries = new Map()
    this.usedScopes = new Set()
    this.uncertain = new Set()
    this.closedRequests = new Set()
  }
  find({ key = null, agent = "", model, keys }) {
    if (!key && this.closedRequests.has(digest(keys.join("\0")))) throw new Error("BROWSER_CONVERSATION_CLOSED")
    if (!key && this.uncertain.has(digest(keys.join("\0")))) throw new Error("BROWSER_TURN_UNCERTAIN")
    let entry
    if (key) {
      entry = key.startsWith("conv-") ? this.entries.get(key) : [...this.entries.values()].find((item) => item.scope === `${agent}\0${key}`)
      if (entry && entry.agent !== agent) throw new Error("BROWSER_CONVERSATION_CONFLICT")
      if (!entry && (key.startsWith("conv-") || this.usedScopes.has(`${agent}\0${key}`))) throw new Error("BROWSER_CONVERSATION_CLOSED")
    } else {
      const matches = [...this.entries.values()].filter((item) => item.agent === agent && item.model === model
        && keys.length === item.expected.length + 1 && same(keys.slice(0, -1), item.expected))
      if (matches.length > 1) throw new Error("BROWSER_CONVERSATION_ID_REQUIRED")
      entry = matches[0]
      if (!entry && [...this.entries.values()].some((item) => item.agent === agent && same(keys, item.request))) throw new Error("BROWSER_CONVERSATION_ID_REQUIRED")
    }
    if (!entry) return null
    if (entry.page.isClosed()) { this.rememberClosed(entry); throw new Error("BROWSER_CONVERSATION_CLOSED") }
    if (entry.model !== model) throw new Error("BROWSER_CONVERSATION_CONFLICT")
    entry.lastUsed = this.clock()
    if (same(keys, entry.request)) return { entry, cached: true }
    if (keys.length !== entry.expected.length + 1 || !same(keys.slice(0, -1), entry.expected)) throw new Error("BROWSER_CONVERSATION_CONFLICT")
    return { entry, cached: false }
  }
  async create(page, { key = null, agent = "", model }) {
    if (this.usedScopes.size >= 1024) throw new Error("BROWSER_SESSION_CAPACITY")
    if (this.entries.size >= this.maximum) {
      const oldest = [...this.entries.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0]
      await this.retire(oldest)
    }
    const id = `conv-${randomUUID()}`
    const scope = key ? `${agent}\0${key}` : `${agent}\0${id}`
    this.usedScopes.add(scope)
    const entry = { id, scope, agent, model, page, lastUsed: this.clock(), answers: 0, request: [], expected: [], answer: "", answerHash: null, submitted: false }
    this.entries.set(id, entry)
    return entry
  }
  markUncertain(keys) {
    if (this.uncertain.size < 1024) this.uncertain.add(digest(keys.join("\0")))
  }
  complete(entry, keys, answer) {
    entry.firstRequestHash ??= digest(keys.join("\0"))
    entry.request = keys
    entry.expected = [...keys, digest(JSON.stringify(["assistant", answer]))]
    entry.answer = answer
    entry.answerHash = digest(answer)
    entry.answers++
    entry.lastUsed = this.clock()
  }
  rememberClosed(entry) {
    this.entries.delete(entry.id)
    if (entry.firstRequestHash) this.closedRequests.add(entry.firstRequestHash)
    if (entry.request.length) this.closedRequests.add(digest(entry.request.join("\0")))
    entry.answer = ""
  }
  async retire(entry) {
    this.rememberClosed(entry)
    await entry.page.close().catch(() => {})
  }
  async sweep() {
    for (const entry of this.entries.values()) if (this.clock() - entry.lastUsed >= this.idleMs || entry.page.isClosed()) await this.retire(entry)
  }
  async close(key, agent = "") {
    const entry = this.entries.get(key) ?? [...this.entries.values()].find((item) => item.scope === `${agent}\0${key}`)
    if (!entry || entry.agent !== agent) return false
    await this.retire(entry)
    return true
  }
}
