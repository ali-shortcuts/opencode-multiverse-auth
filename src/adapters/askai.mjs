import { makeOpenAICompatibleAdapter, apiKeyCredential } from "./openai-compatible.mjs"
import { mapOpenAIModels } from "./openai-compatible.mjs"

export const ASKAI_API_BASE = "https://askai.free/v1"

function askaiCredential(auth) {
  const credential = apiKeyCredential(auth, {
    minLength: 20,
    pattern: /^sk_askai_[A-Za-z0-9_-]{8,}$/
  })
  return credential
}

function mapAskAIModels(payload) {
  const models = mapOpenAIModels(payload, {
    limit: { context: 20_000, output: 4_000 },
    tool_call: false,
    attachment: false
  })
  const availableIds = new Set(
    (Array.isArray(payload?.data) ? payload.data : [])
      .filter((item) => item && item.available !== false)
      .map((item) => item?.id)
      .filter((id) => typeof id === "string")
  )
  return Object.fromEntries(Object.entries(models).filter(([id]) => availableIds.has(id)))
}

function bufferedStream(response) {
  if (!response.ok) return response
  return response.json().then((completion) => {
    const headers = new Headers({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
    const choice = completion?.choices?.[0]
    const content = choice?.message?.content
    const id = typeof completion?.id === "string" ? completion.id : "askai-buffered"
    const model = typeof completion?.model === "string" ? completion.model : "unknown"
    const chunks = [
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`
    ]
    if (typeof content === "string" && content.length) {
      chunks.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`)
    }
    chunks.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: choice?.finish_reason || "stop" }] })}\n\n`)
    if (completion?.usage) chunks.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [], usage: completion.usage })}\n\n`)
    chunks.push("data: [DONE]\n\n")
    return new Response(chunks.join(""), { status: response.status, headers })
  }).catch(() => Response.json({
    error: { message: "AskAI.free returned an invalid JSON completion.", type: "upstream_error" }
  }, { status: 502 }))
}

const base = makeOpenAICompatibleAdapter({
  id: "askai",
  label: "AskAI.free API",
  apiBase: ASKAI_API_BASE,
  modelsPath: "/models",
  chatPath: "/chat/completions",
  vault: false,
  modelsTtlMs: 120_000,
  timeoutMs: 120_000,
  methods: () => [{ type: "api", label: "AskAI.free API key (Pro/Max; paid account required)", placeholder: "sk_askai_…" }],
  credentialOf: askaiCredential,
  fallbackModels: {},
  mapModels: mapAskAIModels,
  modelDefaults: { limit: { context: 20_000, output: 4_000 }, tool_call: false, attachment: false }
})

export const askaiAdapter = {
  ...base,
  bridge: true,
  strictBridgeRoutes: true,
  pinnedEndpoints: true,
  strictCredential: true,
  label: "AskAI.free API",
  async chat(account, body, ctx) {
    if (body?.tools?.length) {
      return Response.json({ error: { message: "AskAI.free API does not document tool calling; remove tools from this request.", type: "unsupported_feature" } }, { status: 400 })
    }
    const wantsStream = body?.stream === true
    const response = await base.chat.call(this, account, { ...body, stream: false }, ctx)
    return wantsStream ? bufferedStream(response) : response
  }
}
