import { makeOpenAICompatibleAdapter, apiKeyCredential } from "./openai-compatible.mjs"

export const g4fAdapter = makeOpenAICompatibleAdapter({
  id: "g4f",
  label: "GPT4Free · Members API",
  apiBase: "https://g4f.space/v1",
  vault: true,
  modelsTtlMs: 300_000,
  methods: () => [{ type: "api", label: "G4F API key (from g4f.dev/api_key.html)", placeholder: "g4f key…" }],
  credentialOf: (auth) => apiKeyCredential(auth, { minLength: 8 }),
  fallbackModels: {
    auto: { id: "auto", name: "Auto (best available)", limit: { context: 1000000, output: 32768 }, tool_call: false, attachment: false },
    "model-router": { id: "model-router", name: "Model Router", limit: { context: 1000000, output: 32768 }, tool_call: false, attachment: false },
    "gpt-oss-120b": { id: "gpt-oss-120b", name: "GPT OSS 120B", limit: { context: 128000, output: 16384 }, tool_call: true, attachment: false },
    "gemini-3.5-flash": { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash", limit: { context: 1000000, output: 32768 }, tool_call: false, attachment: true }
  },
  modelDefaults: { limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false }
})
