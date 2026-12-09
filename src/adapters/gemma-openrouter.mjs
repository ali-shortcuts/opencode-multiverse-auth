import { makeOpenAICompatibleAdapter, apiKeyCredential } from "./openai-compatible.mjs"
import { openrouterAdapter } from "./openrouter.mjs"

const gemmaFallback = Object.fromEntries(
  Object.entries(openrouterAdapter.fallbackModels || {}).filter(([id]) => id.startsWith("google/gemma-"))
)

export const gemmaOpenrouterAdapter = makeOpenAICompatibleAdapter({
  id: "gemma-openrouter",
  label: "Gemma models via OpenRouter",
  kind: "upstream-alias",
  apiBase: openrouterAdapter.defaults.apiBase,
  vault: openrouterAdapter.defaults.vault,
  modelsTtlMs: openrouterAdapter.defaults.modelsTtlMs,
  methods: openrouterAdapter.methods,
  credentialOf: (auth) => apiKeyCredential(auth, { pattern: /^sk-or-[A-Za-z0-9_-]{20,}$/, minLength: 26 }),
  headers: openrouterAdapter.headers,
  fallbackModels: gemmaFallback,
  modelDefaults: openrouterAdapter.modelDefaults,
  mapModels: openrouterAdapter.mapModels,
  modelFilter: (_model, id) => id.startsWith("google/gemma-")
})
