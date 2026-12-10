// This is a closed allowlist, not a configurable endpoint registry.
// Conversation URLs are deliberately not defaults: never reopen somebody's old chat.
const definitions = [
  { id: "duckai", label: "Duck.ai", url: "https://duck.ai/", anonymous: true },
  {
    id: "g4f", label: "G4F Chat", url: "https://g4f.dev/chat/", anonymous: true,
    // Controls inspected in clean CI; sidebar New Chat corrected from live DOM.
    // Catalogue observed; chat still unverified; see docs/PUBLIC-UI-REVIEW.md.
    selectors: {
      composer: "#userInput", send: "#sendButton", newChat: 'button[aria-label="Start a new conversation"]',
      assistant: ".message:has(> .assistant) .content_inner",
      busy: ".stop_generating:not(.stop_generating-hidden)", modelSelect: "#model"
    }
  },
  { id: "askai", label: "AskAI.free", url: "https://askai.free/", anonymous: true },
  { id: "t3-chat", label: "T3 Chat", url: "https://t3.chat/", anonymous: true },
  {
    id: "gemma", label: "Gemma AI", url: "https://gemmaai.online/chat", anonymous: true,
    // Guest runtime two-turn/same-tab flow observed in CI 48361249310.
    // Not Google/cookie/Magpie acceptance or independent model verification.
    selectors: {
      composer: "textarea", send: 'button[aria-label="Send message"]',
      newChat: 'button[aria-label="Start a new chat from the sidebar"]',
      // Reasoning uses chat-markdown too; never combine it with final answers.
      assistant: ".chat-markdown.bg-transparent.text-foreground", busy: 'button[aria-label^="Stop"]',
      modelTrigger: 'button[aria-haspopup="menu"]',
      modelOptions: '[role="menuitem"]:not(:has-text("Upgrade"))', modelIdAttribute: "text"
    }
  },
  { id: "infinall", label: "Infinall", url: "https://app.infinall.ai/", anonymous: false, cookieDomains: Object.freeze(["app.infinall.ai", "infinall.ai"]) },
  { id: "arena", label: "Arena", url: "https://arena.ai/", anonymous: false }
]
export const SITES = Object.freeze(definitions.map((site) => Object.freeze({
  ...site, selectors: Object.freeze(site.selectors ?? {})
})))
export function siteById(id) {
  const site = SITES.find((entry) => entry.id === id)
  if (!site) throw new Error("UNKNOWN_SITE: only the seven browser sites are supported")
  return site
}
export function isSitePage(site, url) {
  try { return new URL(url).origin === new URL(site.url).origin } catch { return false }
}

const SELECTORS = new Set(["composer", "send", "newChat", "assistant", "busy", "done", "error", "modelSelect", "modelTrigger", "modelOptions", "modelIdAttribute"])
export function selectorMap(site, custom = {}) {
  if (!custom || typeof custom !== "object" || Array.isArray(custom)) throw new Error("INVALID_SELECTORS")
  for (const [key, value] of Object.entries(custom)) {
    if (!SELECTORS.has(key) || typeof value !== "string" || !value.trim() || value.length > 512) {
      throw new Error("INVALID_SELECTORS: use only documented CSS selector fields")
    }
  }
  if (custom.modelIdAttribute && custom.modelIdAttribute !== "text" && !/^(?:data-[a-z0-9-]+|value|id)$/.test(custom.modelIdAttribute)) throw new Error("INVALID_MODEL_ATTRIBUTE")
  const pickerKeys = ["modelTrigger", "modelOptions", "modelIdAttribute"]
  if (custom.modelSelect && pickerKeys.some((key) => custom[key])) throw new Error("INVALID_MODEL_PICKER: configure one model selection mechanism")
  const merged = { ...site.selectors, ...custom }
  // A reviewed local mapping may replace the site's default picker type.
  // Do not accidentally retain the opposite default mechanism. Partial
  // custom pickers still fail below unless completed by same-type defaults.
  if (custom.modelSelect) for (const key of pickerKeys) delete merged[key]
  else if (pickerKeys.some((key) => custom[key])) delete merged.modelSelect
  const picker = pickerKeys.filter((key) => merged[key])
  if (picker.length && (picker.length !== 3 || merged.modelSelect)) throw new Error("INVALID_MODEL_PICKER: configure either modelSelect or the complete custom picker")
  return Object.freeze(merged)
}
export function requireChatMapping(selectors) {
  const missing = ["composer", "send", "newChat", "assistant"].filter((key) => !selectors[key])
  if (!selectors.busy && !selectors.done) missing.push("busy or done")
  if (missing.length) throw new Error(`BROWSER_MAPPING_REQUIRED: configure ${missing.join(", ")}; see docs/BROWSER-MAPPING.md`)
}
