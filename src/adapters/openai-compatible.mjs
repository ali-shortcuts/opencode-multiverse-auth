import { extractModels } from "../core/models.mjs"

const safeId = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value)

export function mapOpenAIModels(payload, defaults = {}) {
  return extractModels(payload, defaults)
}

export function makeOpenAICompatibleAdapter({
  id,
  label,
  apiBase,
  modelsPath = "/models",
  chatPath = "/chat/completions",
  vault = true,
  methods,
  credentialOf,
  fallbackModels = {},
  modelDefaults = {},
  headers,
  mapModels = mapOpenAIModels,
  authScheme,
  extraHeaders,
  minTokenLength = 8,
  modelsTtlMs = 300_000,
  timeoutMs = 120_000,
  notice,
  actions = [],
  modelFilter,
  requiresApiBase = false,
  kind = "official-api"
}) {
  return {
    id,
    label,
    sdk: "@ai-sdk/openai-compatible",
    bridge: false,
    kind,
    executable: true,
    requiresApiBase,
    ...(authScheme ? { authScheme } : {}),
    ...(extraHeaders ? { extraHeaders } : {}),
    ...(notice ? { notice } : {}),
    minTokenLength,
    modelDefaults,
    fallbackModels,
    defaults: {
      apiBase,
      modelsPath,
      chatPath,
      modelsTtlMs,
      timeoutMs,
      vault
    },
    actions,
    methods,
    credentialOf,
    async session(account) {
      return account.credential.value
    },
    headers: headers || ((_account, key, extra) => ({
      ...extra,
      ...(key ? { authorization: `Bearer ${key}` } : {})
    })),
    mapModels(payload, defaults) {
      const models = mapModels(payload, defaults)
      if (typeof modelFilter !== "function") return models
      return Object.fromEntries(Object.entries(models).filter(([id, model]) => modelFilter(model, id)))
    },
    async chat(account, body, ctx) {
      if (!body || typeof body !== "object" || !Array.isArray(body.messages)) {
        return Response.json({
          error: { message: "Chat request must contain a messages array.", type: "invalid_request" }
        }, { status: 400 })
      }
      const response = await ctx.fetch(chatPath, {
        method: "POST",
        headers: {
          ...this.headers(account, account.credential.value, {
            "content-type": "application/json",
            accept: body.stream === true ? "text/event-stream" : "application/json"
          })
        },
        body: JSON.stringify(body)
      })
      return response
    },
    _safeModelId: safeId
  }
}

export function apiKeyCredential(auth, { pattern = null, minLength = 8 } = {}) {
  const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""
  if (key.length < minLength || (pattern && !pattern.test(key))) return null
  return { kind: "api-key", value: key }
}

export function anonymousCredential() {
  return { kind: "anonymous", value: "" }
}
