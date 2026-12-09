import { makeOpenAICompatibleAdapter, anonymousCredential } from "./openai-compatible.mjs"

export const g4fFreeAdapter = makeOpenAICompatibleAdapter({
  id: "g4f-free",
  label: "GPT4Free · Pollinations (no sign-in)",
  apiBase: "https://g4f.space/api/pollinations",
  vault: false,
  authScheme: "none",
  minTokenLength: 0,
  modelsTtlMs: 300_000,
  methods: () => [{ type: "anonymous", label: "No sign-in required" }],
  credentialOf: anonymousCredential,
  fallbackModels: {
    "openai-large": { id: "openai-large", name: "OpenAI Large (via Pollinations)", limit: { context: 128000, output: 16384 }, tool_call: true, attachment: true },
    openai: { id: "openai", name: "OpenAI (via Pollinations)", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false },
    mistral: { id: "mistral", name: "Mistral (via Pollinations)", limit: { context: 32768, output: 8192 }, tool_call: false, attachment: false },
    claude: { id: "claude", name: "Claude-compatible (via Pollinations)", limit: { context: 32768, output: 8192 }, tool_call: false, attachment: false }
  },
  modelDefaults: { limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false }
})
