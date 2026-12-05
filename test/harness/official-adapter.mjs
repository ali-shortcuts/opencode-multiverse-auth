// test/harness/official-adapter.mjs
//
// A minimal official-API adapter (bridge: false) so the generic registry
// machinery — models fetching, usage, breaker, retries, guards — can be
// exercised against the fake provider without depending on either real
// web-chat lane.

export const officialAdapter = {
  id: "official",
  label: "Official",
  sdk: "@ai-sdk/openai-compatible",
  bridge: false,
  allowMultiAccount: true,
  minTokenLength: 8,

  defaults: {
    apiBase: "https://official.example/v1",
    modelsPath: "/models",
    usagePath: "/usage",
    checkinPath: "",
    oauthTokenPath: "/oauth/token",
    chatPath: "/chat/completions",
    timeoutMs: 120_000,
    metaTimeoutMs: 20_000,
    maxRetries: 1,
    modelsTtlMs: 600_000,
    usageTtlMs: 45_000
  },

  modelDefaults: {
    limit: { context: 128_000, output: 8_000 },
    tool_call: true,
    reasoning: false,
    attachment: false
  },

  fallbackModels: {
    "fable-5.2": {
      id: "fable-5.2",
      name: "Fable 5.2",
      limit: { context: 200_000, output: 32_000 },
      tool_call: true,
      reasoning: true,
      attachment: true
    }
  },

  methods() {
    return [{ type: "api", label: "Official API key", placeholder: "key…" }]
  },

  credentialOf(auth) {
    if (!auth) return null
    if (auth.type === "api" && auth.key) return { kind: "key", value: String(auth.key).trim() }
    if (auth.type === "oauth" && auth.access) return { kind: "key", value: String(auth.access).trim() }
    return null
  }
}
