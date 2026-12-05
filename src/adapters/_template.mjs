// Skeleton for a new provider adapter. Copy this file, rename the symbol,
// fill in the vendor's real values, then register it in index.mjs with
// defineProvider. Nothing in this file is exported from index.mjs, so
// magpie will never see it until you wire it up.
//
// Two adapter shapes are supported by the registry:
//
// 1. Official-API adapter (bridge: false — the default below)
//      The loader signs requests with the account token and magpie speaks
//      plain OpenAI against <apiBase>. Models/usage come from the vendor's
//      own endpoints.
//
// 2. Web-bridge adapter (bridge: true — see infinall.mjs / arena.mjs)
//      The loader returns a translating fetch: OpenAI chat requests are
//      converted to the site's own protocol inside the plugin, and the
//      site's stream is re-emitted as OpenAI SSE. You must implement
//      credentialOf, chat and (optionally) session/accessToken/refreshAuth.
//      The shape is commented in at the bottom of this file, because a
//      skeleton that only demonstrates half of what it documents is a trap:
//      copy it for a bridge lane and you hit a missing `chat` at runtime.
export const templateAdapter = {
  id: "template",
  label: "Template",
  sdk: "@ai-sdk/openai-compatible",
  bridge: false,
  allowMultiAccount: true,
  minTokenLength: 8,

  actions: [
    { id: "diagnose", label: "Run a self-test" },
    { id: "refresh-usage", label: "Read usage again" }
  ],

  defaults: {
    apiBase: "https://api.example.com/v1",
    modelsPath: "/models",
    usagePath: "/usage",
    checkinPath: "",
    oauthTokenPath: "/oauth/token",
    chatPath: "/chat/completions",
    timeoutMs: 120_000,
    metaTimeoutMs: 20_000,
    maxRetries: 2,
    modelsTtlMs: 600_000,
    usageTtlMs: 45_000,
    authScheme: "bearer"
  },

  modelDefaults: {
    limit: { context: 128_000, output: 16_000 },
    tool_call: true,
    reasoning: false,
    attachment: false
  },

  fallbackModels: {
    "template-default": {
      id: "template-default",
      name: "Template model (configure official API)",
      limit: { context: 128_000, output: 16_000 },
      tool_call: true,
      reasoning: false,
      attachment: false
    }
  },

  methods(options) {
    const list = [{
      type: "api",
      label: "Template API key",
      placeholder: "sk-…"
    }]

    if (options.oauthAuthorizeURL) {
      list.push({
        type: "oauth",
        label: "Sign in with Template",
        authorize: options.oauthAuthorizeURL,
        callback: options.oauthCallback
      })
    }

    return list
  },

  // credentialOf(auth) -> { kind, value, … } is the modern hook both
  // shapes use; a plain tokenFromAuth still works for official adapters.
  credentialOf(auth) {
    if (!auth) return null
    if (auth.type === "api" && auth.key) {
      return { kind: "key", value: String(auth.key).trim() }
    }
    if (auth.type === "oauth" && auth.access) {
      return { kind: "key", value: String(auth.access).trim() }
    }
    return null
  }

  // --- only for bridge: true ------------------------------------------------
  //
  // chat(account, body, ctx) -> Response
  //
  // For a web-bridge lane this is the whole translation: take the OpenAI
  // request body, call the site, and return either an OpenAI SSE stream or a
  // rebuilt error. Nothing here is called while bridge is false, so the
  // skeleton leaves it out rather than shipping a stub that looks finished.
  //
  // async chat(account, body, ctx) {
  //   const requested = body?.model
  //   const messages = Array.isArray(body?.messages) ? body.messages : []
  //   // 1. fold the transcript into whatever the site expects
  //   // 2. (url, init) => Response, through ctx.fetch so the caller's abort
  //   //    signal survives
  //   // 3. re-emit the site's stream as OpenAI chunks with openAiSseWriter
  //   // 4. on refusal, sseErrorResponse(status, message, upstreamResponse) so
  //   //    Retry-After and the x-ratelimit-* family reach magpie
  // }
}
