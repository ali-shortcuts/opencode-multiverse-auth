import { makeOpenAICompatibleAdapter, apiKeyCredential } from "./openai-compatible.mjs"

export const GOOGLE_GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/openai"

export const googleGeminiAdapter = makeOpenAICompatibleAdapter({
  id: "google-gemini",
  label: "Google Gemini API",
  apiBase: GOOGLE_GEMINI_API_BASE,
  modelsPath: "/models",
  chatPath: "/chat/completions",
  vault: false,
  modelsTtlMs: 300_000,
  timeoutMs: 180_000,
  methods: () => [{ type: "api", label: "Google AI Studio API key", placeholder: "AIza…" }],
  credentialOf: (auth) => apiKeyCredential(auth, {
    minLength: 20,
    pattern: /^[A-Za-z0-9_-]{20,256}$/
  }),
  fallbackModels: {},
  modelDefaults: { limit: { context: 128_000, output: 8_192 }, tool_call: true, attachment: false }
})

googleGeminiAdapter.pinnedEndpoints = true
googleGeminiAdapter.strictCredential = true
