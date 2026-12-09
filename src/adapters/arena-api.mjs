import { readModelCatalogue } from "../core/models.mjs"

export const ARENA_API_BASE = "https://api.arena.ai/v1"
const ROUTER = "coding-router-preview"
const GATEWAY_ERRORS = new Map([
  ["paid_credits_required", "This direct model needs paid or all-model credits. Check the Arena workspace balance."],
  ["out_of_credits", "This Arena workspace is out of eligible credits."],
  ["insufficient_credits_for_request", "This request exceeds the available Arena workspace credits."],
  ["insufficient_credits", "This Arena workspace has insufficient eligible credits."],
  ["organization_client_restricted", "This Arena workspace does not allow this API client. Ask the workspace admin about API client access."],
  ["organization_model_restricted", "This model is not enabled for this Arena workspace. Refresh the model list."],
  ["organization_denied", "This Arena workspace does not permit the request."],
  ["unsupported_model", "The Arena API does not recognize this model. Refresh the model list and select an exact API ID."],
  ["invalid_or_inactive_api_key", "The Arena API key is invalid or inactive. Replace it in the Arena API sign-in settings."],
  ["missing_or_invalid_bearer_token", "The Arena API did not accept the API key. Check the Arena API sign-in settings."]
])
const STATUS_MESSAGES = new Map([
  [400, "Arena API rejected the request."],
  [401, "Arena API rejected the API key. Check the Arena API sign-in settings."],
  [402, "Arena API requires eligible workspace credits for this request."],
  [403, "Arena API denied access. Check workspace, client and model permissions."],
  [429, "Arena API rate limit reached. Wait before retrying."]
])

function apiError(status, message, code, headers) {
  return Response.json({ error: { message, type: "arena_api_error", code } }, { status, headers })
}

async function gatewayError(response) {
  const body = await readModelCatalogue(response, AbortSignal.timeout(2_000), 16 * 1024).catch(() => null)
  const knownCode = GATEWAY_ERRORS.has(body?.error?.code) ? body.error.code : null
  const message = GATEWAY_ERRORS.get(knownCode) || STATUS_MESSAGES.get(response.status) || `Arena API returned HTTP ${response.status}.`
  const headers = new Headers()
  for (const name of ["retry-after", "x-arena-trace-id"]) {
    const value = response.headers.get(name)
    if (value && value.length <= 128 && /^[A-Za-z0-9 .,:_+-]+$/.test(value)) headers.set(name, value)
  }
  return apiError(response.status, message, knownCode || `http_${response.status}`, headers)
}

const list = (payload) => payload?.object === "list" && Array.isArray(payload.data) ? payload.data : null

export const arenaApiAdapter = {
  id: "arena-api",
  label: "Arena API (official)",
  sdk: "@ai-sdk/openai-compatible",
  bridge: true,
  strictBridgeRoutes: true,
  defaults: {
    apiBase: ARENA_API_BASE,
    modelsPath: "/models",
    chatPath: "/chat/completions",
    modelsTtlMs: 120_000,
    timeoutMs: 180_000,
    vault: false
  },
  fallbackModels: {},
  actions: [{ id: "refresh-models", label: "Refresh official Arena API models" }],
  methods: () => [{ type: "api", label: "Arena platform API key (not a browser cookie)" }],
  credentialOf(auth) {
    const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""
    // Reject obvious web session and header formats, but do not assume an
    // undocumented API key prefix. The gateway validates the actual key.
    return /^[A-Za-z0-9_.~+/-]{10,1024}={0,2}$/.test(key) && !/^(?:base64-|arena-auth-prod-v1(?:\.|$))/.test(key)
      ? { kind: "api-key", value: key } : null
  },
  async session(account) { return account.credential.value },
  headers(_account, key, extra) {
    return { ...extra, authorization: `Bearer ${key}` }
  },
  isAuthoritativeEmptyCatalogue(payload) { return list(payload)?.length === 0 },
  mapModels(payload) {
    const models = Object.create(null)
    for (const raw of list(payload) || []) {
      const id = raw?.id
      if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(id) || Object.hasOwn(models, id)) continue
      const router = id === ROUTER
      const positive = (value) => Number.isSafeInteger(value) && value > 0 && value <= 10_000_000
      const context = positive(raw.context_window) ? raw.context_window : router ? 1_000_000 : undefined
      const output = positive(raw.max_output_tokens) ? raw.max_output_tokens : router ? 128_000 : undefined
      models[id] = {
        id,
        name: router ? "Arena Coding Router" : id,
        ...(context && output ? { limit: { context, output } } : {}),
        tool_call: router || raw.capabilities?.tool_call === true,
        attachment: router || raw.capabilities?.vision === true,
        reasoning: raw.capabilities?.reasoning === true
      }
    }
    return models
  },
  async chat(account, body, ctx) {
    if (typeof body.model !== "string" || !body.model.trim() || !Array.isArray(body.messages)) {
      return apiError(400, "Select an exact Arena API model ID and send a messages array.", "invalid_request")
    }
    const response = await ctx.fetch("/chat/completions", {
      method: "POST",
      headers: this.headers(account, account.credential.value, {
        "content-type": "application/json",
        accept: body.stream === true ? "text/event-stream" : "application/json"
      }),
      body: JSON.stringify(body)
    })
    return response.ok ? response : gatewayError(response)
  }
}
