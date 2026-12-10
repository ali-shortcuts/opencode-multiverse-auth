// This is a closed allowlist, not a configurable endpoint registry.
// Conversation URLs are deliberately not defaults: never reopen somebody's old chat.
const definitions = [
  {
    id: "duckai", label: "Duck.ai", url: "https://duck.ai/", anonymous: true,
    // Partial reviewed controls only. No final-assistant/lifecycle acceptance:
    // requireChatMapping still refuses connection/chat until assistant is known.
    // BLOCKED (see duck/DUCK-COMPLETION.md, items B1-B3): the following keys
    // are ABSENT and must NOT be guessed from the model menu or from a
    // generic DOM container. Supply them only from live DOM evidence of
    // an ALREADY completed response, inspected on Windows:
    //   assistant — final-answer elements only (B1)
    //   done      — terminal marker INSIDE the new assistant element (B2),
    //               or an explicit "no done marker observed" record
    //   error     — reviewed visible site-error marker (B3), or an explicit
    //               "no error marker observed" record
    // Guest-only for this integration: manualGoogleStatus("duckai") is
    // "not-offered". Never invent Google support for Duck.ai.
    selectors: {
      composer: 'textarea[name="user-prompt"]', send: 'button[type="submit"][aria-label="Ask"]',
      newChat: 'button:has-text("New Chat")', busy: 'button[aria-label="Stop generating"]',
      modelTrigger: 'button[data-testid="model-picker-button"]',
      modelOptions: 'button[role="menuitemradio"]', modelIdAttribute: "data-testid"
    }
  },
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
  {
    id: "askai", label: "AskAI.free", url: "https://askai.free/", anonymous: true,
    // Controls observed after the public form; not an editable authorized chat
    // or a complete map. Never guess assistant/completion/picker selectors.
    selectors: { composer: "#messageInput", newChat: "#newChatButton", send: "#sendButton" }
  },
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
// Availability of a manual method is not proof of a completed Google login.
// Do not invent Google support for the reviewed guest-only/email-only UIs.
export function manualGoogleStatus(id) {
  siteById(id)
  if (id === "duckai") return "not-offered"
  if (id === "infinall") return "not-observed"
  return "if-offered"
}
export function isSitePage(site, url) {
  try { return new URL(url).origin === new URL(site.url).origin } catch { return false }
}

const SELECTORS = new Set(["composer", "send", "newChat", "assistant", "busy", "done", "error", "modelSelect", "modelTrigger", "modelOptions", "modelIdAttribute"])
const PICKER_KEYS = ["modelTrigger", "modelOptions", "modelIdAttribute"]
function validateSelectorFields(selectors) {
  if (!selectors || typeof selectors !== "object" || Array.isArray(selectors)) throw new Error("INVALID_SELECTORS")
  for (const [key, value] of Object.entries(selectors)) {
    if (!SELECTORS.has(key) || typeof value !== "string" || !value.trim() || value.length > 512) {
      throw new Error("INVALID_SELECTORS: use only documented CSS selector fields")
    }
  }
  if (selectors.modelIdAttribute && selectors.modelIdAttribute !== "text" && !/^(?:data-[a-z0-9-]+|value|id)$/.test(selectors.modelIdAttribute)) throw new Error("INVALID_MODEL_ATTRIBUTE")
  if (selectors.modelSelect && PICKER_KEYS.some((key) => selectors[key])) throw new Error("INVALID_MODEL_PICKER: configure one model selection mechanism")
}
// Merge each trusted local layer without retaining the opposite picker type.
// Validate both layers before an override can hide malformed saved fields.
// Completeness is checked only after the site defaults are applied, so an
// intentional same-type partial override can inherit reviewed fields.
export function mergeSelectorMaps(base = {}, custom = {}) {
  validateSelectorFields(base)
  validateSelectorFields(custom)
  const merged = { ...base, ...custom }
  if (custom.modelSelect) for (const key of PICKER_KEYS) delete merged[key]
  else if (PICKER_KEYS.some((key) => custom[key])) delete merged.modelSelect
  return Object.freeze(merged)
}
export function selectorMap(site, custom = {}) {
  const merged = mergeSelectorMaps(site.selectors, custom)
  const picker = PICKER_KEYS.filter((key) => merged[key])
  if (picker.length && (picker.length !== 3 || merged.modelSelect)) throw new Error("INVALID_MODEL_PICKER: configure either modelSelect or the complete custom picker")
  return merged
}
export function requireChatMapping(selectors) {
  const missing = ["composer", "send", "newChat", "assistant"].filter((key) => !selectors[key])
  if (!selectors.busy && !selectors.done) missing.push("busy or done")
  if (missing.length) throw new Error(`BROWSER_MAPPING_REQUIRED: configure ${missing.join(", ")}; see docs/BROWSER-MAPPING.md`)
}
