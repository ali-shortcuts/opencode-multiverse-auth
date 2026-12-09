import { makeOpenAICompatibleAdapter, apiKeyCredential } from "./openai-compatible.mjs"

function mapOpenRouterModels(payload, defaults = {}) {
  const models = Object.create(null)
  for (const raw of Array.isArray(payload?.data) ? payload.data : []) {
    if (typeof raw?.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(raw.id)) continue
    const modalities = Array.isArray(raw.architecture?.input_modalities) ? raw.architecture.input_modalities : []
    const context = Number(raw.context_length) > 0 ? Number(raw.context_length) : defaults.limit?.context || 128000
    const output = Number(raw.top_provider?.max_completion_tokens) > 0
      ? Number(raw.top_provider.max_completion_tokens)
      : defaults.limit?.output || 16384
    const pricing = raw.pricing || {}
    // Metadata is the source of truth. An absent capability is intentionally
    // false; guessing from a model name causes tool requests to fail at runtime.
    const toolCall = Array.isArray(raw.supported_parameters) && raw.supported_parameters.includes("tools")
    const reasoning = Array.isArray(raw.supported_parameters) && raw.supported_parameters.includes("reasoning")
    models[raw.id] = {
      id: raw.id,
      name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
      limit: { context, output },
      tool_call: toolCall,
      reasoning,
      attachment: modalities.includes("image") || modalities.includes("file"),
      ...(pricing.prompt === "0" && pricing.completion === "0" ? { free: true } : {})
    }
  }
  return models
}

export const openrouterAdapter = makeOpenAICompatibleAdapter({
  id: "openrouter",
  label: "OpenRouter (GemmaAI-compatible)",
  apiBase: "https://openrouter.ai/api/v1",
  vault: true,
  modelsTtlMs: 300000,
  methods: () => [{ type: "api", label: "OpenRouter API key (openrouter.ai/keys)", placeholder: "sk-or-…" }],
  credentialOf: (auth) => apiKeyCredential(auth, { pattern: /^sk-or-[A-Za-z0-9_-]{20,}$/, minLength: 26 }),
  headers: (_account, key, extra) => ({
    ...extra,
    authorization: `Bearer ${key}`,
    "http-referer": "https://github.com/ali-shortcuts/opencode-multiverse-auth",
    "x-openrouter-title": "opencode-multiverse-auth"
  }),
  mapModels: mapOpenRouterModels,
  fallbackModels: {
    "google/gemma-2-27b-it": { id: "google/gemma-2-27b-it", name: "Gemma 2 27B", limit: { context: 8192, output: 4096 }, tool_call: false, attachment: false },
    "google/gemma-2-9b-it:free": { id: "google/gemma-2-9b-it:free", name: "Gemma 2 9B (free)", limit: { context: 8192, output: 4096 }, tool_call: false, attachment: false },
    "meta-llama/llama-4-maverick": { id: "meta-llama/llama-4-maverick", name: "Llama 4 Maverick", limit: { context: 128000, output: 16384 }, tool_call: true, attachment: true },
    "meta-llama/llama-4-scout": { id: "meta-llama/llama-4-scout", name: "Llama 4 Scout", limit: { context: 128000, output: 16384 }, tool_call: true, attachment: true },
    "deepseek/deepseek-v3": { id: "deepseek/deepseek-v3", name: "DeepSeek V3", limit: { context: 128000, output: 16384 }, tool_call: true, attachment: false },
    "deepseek/deepseek-r1": { id: "deepseek/deepseek-r1", name: "DeepSeek R1", limit: { context: 128000, output: 16384 }, tool_call: false, reasoning: true, attachment: false },
    "openai/gpt-4o-mini": { id: "openai/gpt-4o-mini", name: "GPT-4o Mini", limit: { context: 128000, output: 16384 }, tool_call: true, attachment: true },
    "anthropic/claude-3-haiku": { id: "anthropic/claude-3-haiku", name: "Claude 3 Haiku", limit: { context: 200000, output: 8192 }, tool_call: true, attachment: false }
  },
  modelDefaults: { limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false }
})
