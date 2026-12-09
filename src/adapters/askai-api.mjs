import { makeOpenAICompatibleAdapter, apiKeyCredential } from "./openai-compatible.mjs"

export const askaiApiAdapter = makeOpenAICompatibleAdapter({
  id: "askai-api",
  label: "AskAI API · Pro/Max",
  // AskAI's API host must be supplied from the official dashboard/docs. Never guess it.
  apiBase: process.env.ASKAI_API_BASE,
  requiresApiBase: true,
  vault: true,
  methods: () => [{ type: "api", label: "AskAI Pro/Max API key" }],
  credentialOf: (auth) => apiKeyCredential(auth, { minLength: 8 }),
  notice: "Requires an AskAI Pro or Max API key and ASKAI_API_BASE from the official documentation.",
  actions: [{ id: "askai-api-status", label: "AskAI API status" }]
})
