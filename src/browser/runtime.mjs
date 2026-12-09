import { chromium } from "playwright-core"
import { siteById, selectorMap, requireChatMapping } from "./sites.mjs"
import { newProfileId, profilePath, validProfileId, removeProfile } from "./profiles.mjs"
import { assertReady, freshChat, discoverModels, selectModel, sendChat, transcriptOf } from "./ui.mjs"
import { confirmationPage } from "./confirmation.mjs"
import { parseSiteCookies } from "./cookies.mjs"
import { ConversationPool, messageKeys, digest, validConversationKey } from "./conversations.mjs"

const ALLOWED_OPTIONS = new Set(["selectors", "channel", "executablePath", "timeoutMs", "maxConversations", "conversationIdleMs"])
export function validateOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("INVALID_BROWSER_OPTIONS")
  for (const key of Object.keys(options)) if (!ALLOWED_OPTIONS.has(key)) throw new Error(`BROWSER_ONLY_POLICY: unsupported option ${key}`)
  if (options.channel && !["chrome", "msedge", "chromium"].includes(options.channel)) throw new Error("INVALID_BROWSER_CHANNEL")
  if (options.executablePath !== undefined && (typeof options.executablePath !== "string" || !options.executablePath)) throw new Error("INVALID_BROWSER_EXECUTABLE")
  for (const [key, min, max] of [["timeoutMs", 1000, 600_000], ["maxConversations", 1, 16], ["conversationIdleMs", 60_000, 86_400_000]]) {
    if (options[key] !== undefined && (!Number.isInteger(options[key]) || options[key] < min || options[key] > max)) throw new Error("INVALID_BROWSER_OPTIONS")
  }
}
export function profileOf(auth, siteId) {
  if (auth?.type !== "oauth" || auth.refresh !== `browser:${siteId}` || !validProfileId(auth.access)) return null
  return auth.access
}

// Browser UI is the only upstream transport. Explicit cookie import only seeds
// that isolated browser; it never creates an HTTP request client or exports tokens.
export class BrowserRuntime {
  constructor(siteId, options = {}) {
    validateOptions(options)
    this.site = siteById(siteId)
    this.selectors = selectorMap(this.site, options.selectors)
    this.options = Object.freeze({ ...options })
    this.contexts = new Map()
    this.starting = new Map()
    this.queues = new Map()
    this.helpers = new Set()
    this.cataloguePages = new Map()
    this.catalogues = new Map()
    this.pools = new Map()
    this.disposed = false
    this.reaper = setInterval(() => {
      for (const [profile, pool] of this.pools) void this.serial(profile, () => pool.sweep()).catch(() => {})
    }, Math.min(options.conversationIdleMs || 1_200_000, 60_000))
    this.reaper.unref?.()
  }
  pool(profile) {
    if (!this.pools.has(profile)) this.pools.set(profile, new ConversationPool({ maximum: this.options.maxConversations || 8, idleMs: this.options.conversationIdleMs || 1_200_000 }))
    return this.pools.get(profile)
  }
  async context(profile) {
    if (this.disposed) throw new Error("BROWSER_RUNTIME_CLOSED")
    if (this.contexts.has(profile)) return this.contexts.get(profile)
    if (this.starting.has(profile)) return this.starting.get(profile)
    const opening = (async () => {
      let path
      try { path = await profilePath(this.site.id, profile) }
      catch { throw new Error("BROWSER_PROFILE_UNAVAILABLE: check local directory permissions; do not share profiles") }
      let context
      try {
        context = await chromium.launchPersistentContext(path, {
          headless: false, chromiumSandbox: true,
          ...(this.options.executablePath ? { executablePath: this.options.executablePath } : { channel: this.options.channel || "chrome" }),
          viewport: null, acceptDownloads: false
        })
      } catch {
        throw new Error("BROWSER_LAUNCH_FAILED: install local Chrome/Edge, check the graphical desktop, or close another process using this profile. Remote/headless Google login is not supported.")
      }
      if (this.disposed) { await context.close(); throw new Error("BROWSER_RUNTIME_CLOSED") }
      context.setDefaultTimeout(10_000)
      context.on("close", () => {
        if (this.contexts.get(profile) === context) this.contexts.delete(profile)
        this.cataloguePages.delete(profile)
        this.catalogues.delete(profile)
      })
      this.contexts.set(profile, context)
      return context
    })().finally(() => this.starting.delete(profile))
    this.starting.set(profile, opening)
    return opening
  }
  async authorize(mode = "browser") {
    if (!["browser", "cookies"].includes(mode)) throw new Error("INVALID_BROWSER_AUTH_MODE")
    // A missing chat map must not prevent the owner from opening the site.
    // It still blocks confirmation: browser access is not a working chat bridge.
    let mappingRequired = false
    try { requireChatMapping(this.selectors) } catch { mappingRequired = true }
    const profile = newProfileId()
    const context = await this.context(profile)
    try {
      const page = context.pages()[0] || await context.newPage()
      // Cookie mode imports before navigating the provider; no pre-import
      // anonymous session is silently combined with the supplied session.
      if (mode === "browser") await page.goto(this.site.url, { waitUntil: "domcontentloaded", timeout: 45_000 })
      const helper = await confirmationPage({
        label: this.site.label, mappingRequired,
        ...(mode === "cookies" ? { importCookies: async (text) => {
          const cookies = parseSiteCookies(text, this.site)
          await context.addCookies(cookies)
          await page.goto(this.site.url, { waitUntil: "domcontentloaded", timeout: 45_000 })
        } } : {}),
        validate: async () => {
          for (const candidate of context.pages()) {
            if (new URL(this.site.url).origin !== new URL(candidate.url()).origin) continue
            try {
              const models = await discoverModels(candidate, this.site, this.selectors)
              this.cataloguePages.set(profile, candidate)
              this.catalogues.set(profile, models)
              return
            } catch {}
          }
          throw new Error("BROWSER_NOT_READY")
        }
      })
      this.helpers.add(helper)
      const completed = helper.completion.then(() => ({
        type: "success", access: profile, refresh: `browser:${this.site.id}`, expires: 0
      })).catch(async (error) => {
        await context.close().catch(() => {})
        this.cataloguePages.delete(profile)
        this.catalogues.delete(profile)
        await removeProfile(this.site.id, profile).catch(() => {})
        throw error
      }).finally(() => this.helpers.delete(helper))
      completed.catch(() => {})
      return {
        url: helper.url, method: "auto",
        instructions: (mappingRequired ? "Chat integration is not configured for this site. The browser can be used for sign-in/inspection, but confirmation cannot connect models until a selector map is configured and the connection restarted. See docs/BROWSER-MAPPING.fa.md. " : "") + (mode === "cookies"
          ? "Select your own site's JSON cookie file on the local helper page. It is imported only into the separate browser, never into host credentials or an API client. Check the website, then confirm to discover models. Never provide Google cookies or share this file in chat."
          : "Use the separate browser. Choose Google on the website where offered, or guest mode where permitted. Confirm on the local helper page to discover the session's models. No registration is forced on guest sites."),
        callback: () => completed
      }
    } catch {
      await context.close().catch(() => {})
      await removeProfile(this.site.id, profile).catch(() => {})
      throw new Error("BROWSER_SIGN_IN_FAILED: check local browser and site access; see the mapping guide")
    }
  }
  async serial(profile, operation, signal) {
    if (!validProfileId(profile)) throw new Error("BROWSER_LOGIN_REQUIRED")
    const previous = this.queues.get(profile) || Promise.resolve()
    const current = previous.catch(() => {}).then(() => {
      if (this.disposed) throw new Error("BROWSER_RUNTIME_CLOSED")
      signal?.throwIfAborted()
      return operation()
    })
    this.queues.set(profile, current)
    const clear = () => { if (this.queues.get(profile) === current) this.queues.delete(profile) }
    current.then(clear, clear)
    if (!signal) return current
    let onAbort
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    try { return await Promise.race([current, cancelled]) }
    finally { signal.removeEventListener("abort", onAbort) }
  }
  async models(profile) { return this.serial(profile, () => this.readModels(profile)) }
  async readModels(profile) {
    const context = await this.context(profile)
    let page = this.cataloguePages.get(profile)
    if (!page || page.isClosed()) {
      const managed = new Set([...this.pool(profile).entries.values()].map((entry) => entry.page))
      page = context.pages().find((candidate) => !managed.has(candidate)) || await context.newPage()
      if (new URL(page.url()).origin !== new URL(this.site.url).origin) await page.goto(this.site.url, { waitUntil: "domcontentloaded", timeout: 45_000 })
      this.cataloguePages.set(profile, page)
    }
    const models = await discoverModels(page, this.site, this.selectors)
    this.catalogues.set(profile, models)
    return models
  }
  async chat(profile, request, signal) { return (await this.chatTurn(profile, request, signal)).text }
  async chatTurn(profile, request, signal, scope = {}) {
    if (request.tools?.length || request.tool_choice && request.tool_choice !== "none") throw new Error("BROWSER_TEXT_ONLY: tool calling is not supported")
    const prompt = transcriptOf(request.messages)
    const keys = messageKeys(request.messages)
    if (typeof request.model !== "string") throw new Error("BROWSER_MODEL_REQUIRED")
    if (request.n !== undefined && request.n !== 1) throw new Error("BROWSER_SINGLE_RESPONSE_ONLY")
    for (const key of ["response_format", "temperature", "top_p", "max_tokens", "max_completion_tokens", "seed", "stop"]) if (request[key] !== undefined) throw new Error(`BROWSER_UNSUPPORTED_PARAMETER: ${key}`)
    const identity = { key: scope.key ?? request.conversation_id ?? null, agent: scope.agent ?? "", model: request.model, keys }
    if (identity.key !== null && !validConversationKey(identity.key) || identity.agent && !/^[a-f0-9]{64}$/.test(identity.agent)) throw new Error("BROWSER_INVALID_CONVERSATION")
    return this.serial(profile, async () => {
      const pool = this.pool(profile)
      await pool.sweep()
      const found = pool.find(identity)
      if (found?.cached) return { text: found.entry.answer, conversationId: found.entry.id, cached: true }
      if (!found && !identity.key && request.messages.some((message) => message.role === "assistant")) throw new Error("BROWSER_CONVERSATION_ID_REQUIRED")
      const context = await this.context(profile)
      let entry = found?.entry
      if (entry) entry.submitted = false
      let page = entry?.page
      if (!page) {
        if (pool.usedScopes.size >= 1024) throw new Error("BROWSER_SESSION_CAPACITY")
        const available = await this.readModels(profile)
        if (!available.has(request.model)) throw new Error("BROWSER_MODEL_UNAVAILABLE")
        // Reserve pool capacity BEFORE opening a new tab; never transiently
        // grow unbounded when many distinct host sessions arrive.
        if (pool.entries.size >= pool.maximum) await pool.retire([...pool.entries.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0])
        page = await context.newPage()
      }
      const abort = () => { void page.close().catch(() => {}) }
      signal?.addEventListener("abort", abort, { once: true })
      let browserStage = "open-conversation"
      try {
        signal?.throwIfAborted()
        if (!entry) {
          await page.goto(this.site.url, { waitUntil: "domcontentloaded", timeout: 45_000 })
          browserStage = "new-chat"
          await freshChat(page, this.site, this.selectors)
          browserStage = "conversation-catalogue"
          const models = await discoverModels(page, this.site, this.selectors)
          const model = models.get(request.model)
          if (!model) throw new Error("BROWSER_MODEL_UNAVAILABLE: refresh the model list")
          browserStage = "select-model"
          await selectModel(page, this.selectors, model)
          entry = await pool.create(page, identity)
        } else {
          browserStage = "validate-continuation"
          await assertReady(page, this.site, this.selectors)
          const answers = page.locator(this.selectors.assistant).filter({ visible: true })
          if (await answers.count() !== entry.answers || digest((await answers.last().innerText()).trim()) !== entry.answerHash) throw new Error("BROWSER_CONVERSATION_CONFLICT")
          const models = await discoverModels(page, this.site, this.selectors)
          const model = models.get(entry.model)
          if (!model) throw new Error("BROWSER_MODEL_UNAVAILABLE")
          if (this.selectors.modelSelect && model.value !== null && await page.locator(this.selectors.modelSelect).inputValue() !== model.value) throw new Error("BROWSER_CONVERSATION_CONFLICT")
          if (this.selectors.modelTrigger && model.value !== null) {
            await selectModel(page, this.selectors, model, { preserveCurrent: true })
            if (await answers.count() !== entry.answers || digest((await answers.last().innerText()).trim()) !== entry.answerHash) throw new Error("BROWSER_CONVERSATION_CONFLICT")
          }
        }
        const nextPrompt = found ? transcriptOf([request.messages.at(-1)]) : prompt
        browserStage = "send-and-wait"
        const text = await this.sendTurn(page, {
          prompt: nextPrompt, signal, timeoutMs: this.options.timeoutMs || 120_000,
          expectedAnswers: entry.answers, onSubmit: () => { entry.submitted = true }
        })
        signal?.throwIfAborted()
        pool.complete(entry, keys, text)
        return { text, conversationId: entry.id, cached: false }
      } catch (error) {
        // Bounded structural diagnostics only; never export page content,
        // selectors, URLs, profile IDs, prompts or raw browser exception text.
        if (error instanceof Error && Object.isExtensible(error)) {
          Object.defineProperties(error, {
            browserStage: { value: browserStage, configurable: true },
            dispatchAttempted: { value: entry?.submitted === true, configurable: true }
          })
        }
        if (entry) {
          if (entry.submitted) pool.markUncertain(keys)
          await pool.retire(entry)
        } else await page.close().catch(() => {})
        throw error
      } finally { signal?.removeEventListener("abort", abort) }
    }, signal)
  }
  async sendTurn(page, options) {
    return sendChat(page, this.site, this.selectors, options)
  }
  async closeConversation(profile, key, agent = "") {
    return this.serial(profile, () => this.pool(profile).close(key, agent))
  }
  async dispose() {
    this.disposed = true
    clearInterval(this.reaper)
    for (const helper of this.helpers) helper.cancel()
    await Promise.allSettled([...this.starting.values()])
    await Promise.allSettled([...this.pools.values()].flatMap((pool) => [...pool.entries.values()].map((entry) => pool.retire(entry))))
    await Promise.allSettled([...this.contexts.values()].map((context) => context.close()))
    this.contexts.clear()
    this.catalogues.clear()
    this.cataloguePages.clear()
    this.pools.clear()
  }
}
