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

const statusCode = (status) => status === 401 ? "AUTH_INVALID" : status === 402 ? "QUOTA_EXHAUSTED" : status === 403 ? "PLAN_API_UNAVAILABLE" : undefined
const baseChat = askaiApiAdapter.chat
askaiApiAdapter.chat = async function chat(account, body, ctx) {
  const response = await baseChat.call(this, account, body, ctx)
  const code = statusCode(response.status)
  if (!code) return response
  const headers = new Headers({ "content-type": "application/json" })
  const retryAfter = response.headers.get("retry-after")
  if (retryAfter) headers.set("retry-after", retryAfter)
  return Response.json({ error: { code, message: `AskAI API request failed (${code}).` } }, { status: response.status, headers })
}
