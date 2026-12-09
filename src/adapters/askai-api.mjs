import { makeOpenAICompatibleAdapter, apiKeyCredential } from "./openai-compatible.mjs"

export const askaiApiAdapter = makeOpenAICompatibleAdapter({
  id: "askai-api",
  label: "AskAI API · Pro/Max",
  // The official API is documented on the same origin. Keep an override for
  // compatible deployments, but do not make a documented public base look
  // like an unknown/private endpoint.
  apiBase: process.env.ASKAI_API_BASE || "https://askai.free",
  vault: true,
  methods: () => [{ type: "api", label: "AskAI Pro/Max API key" }],
  credentialOf: (auth) => apiKeyCredential(auth, { minLength: 8 }),
  notice: "Requires an AskAI Pro or Max API key. The official base is https://askai.free; set ASKAI_API_BASE only for an approved compatible endpoint.",
  actions: [{ id: "askai-api-status", label: "AskAI API status" }]
})

const statusCode = (status) => status === 401 ? "AUTH_INVALID" : status === 402 ? "QUOTA_EXHAUSTED" : status === 403 ? "PLAN_API_UNAVAILABLE" : undefined
const baseChat = askaiApiAdapter.chat
askaiApiAdapter.chat = async function chat(account, body, ctx) {
  // AskAI documents Chat Completions but does not support streaming yet.
  const response = await baseChat.call(this, account, { ...body, stream: false }, ctx)
  const code = statusCode(response.status)
  if (!code) return response
  const headers = new Headers({ "content-type": "application/json" })
  const retryAfter = response.headers.get("retry-after")
  if (retryAfter) headers.set("retry-after", retryAfter)
  return Response.json({ error: { code, message: `AskAI API request failed (${code}).` } }, { status: response.status, headers })
}
