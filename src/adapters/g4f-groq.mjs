import { makeOpenAICompatibleAdapter, anonymousCredential } from "./openai-compatible.mjs"

export const g4fGroqAdapter = makeOpenAICompatibleAdapter({
  id: "g4f-groq",
  label: "GPT4Free · Groq (no sign-in)",
  apiBase: "https://g4f.space/api/groq",
  vault: false,
  authScheme: "none",
  minTokenLength: 0,
  modelsTtlMs: 300_000,
  methods: () => [{ type: "anonymous", label: "No sign-in required" }],
  credentialOf: anonymousCredential,
  fallbackModels: {
    "llama-3.3-70b-versatile": { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B", limit: { context: 128000, output: 32768 }, tool_call: true, attachment: false },
    "llama-3.1-8b-instant": { id: "llama-3.1-8b-instant", name: "Llama 3.1 8B", limit: { context: 128000, output: 32768 }, tool_call: false, attachment: false },
    "mixtral-8x7b-32768": { id: "mixtral-8x7b-32768", name: "Mixtral 8x7B", limit: { context: 32768, output: 32768 }, tool_call: false, attachment: false },
    "gemma2-9b-it": { id: "gemma2-9b-it", name: "Gemma 2 9B", limit: { context: 8192, output: 8192 }, tool_call: false, attachment: false }
  },
  modelDefaults: { limit: { context: 128000, output: 32768 }, tool_call: false, attachment: false }
})
