export const askaiAdapter = {
  id: "askai",
  label: "AskAI.free ⚠ research-only",
  sdk: "@ai-sdk/openai-compatible",
  bridge: true,
  webSession: true,
  defaults: { apiBase: "https://askai.free", modelsPath: "", timeoutMs: 60000, vault: false },
  notice: "AskAI.free does not publish a supported chat protocol here. Its terms and API must be reviewed before any automation.",
  disclaimer: "Research-only placeholder. No request is sent until AskAI publishes or authorizes a documented API.",
  fallbackModels: {
    "chatgpt-6-luna": { id: "chatgpt-6-luna", name: "ChatGPT 6 Luna", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false },
    "chatgpt-5-5": { id: "chatgpt-5-5", name: "ChatGPT 5.5", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false },
    "claude-sonnet-3-5": { id: "claude-sonnet-3-5", name: "Claude Sonnet 3.5", limit: { context: 200000, output: 8192 }, tool_call: false, attachment: false },
    "deepseek-r1": { id: "deepseek-r1", name: "DeepSeek R1", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false },
    "gemini-3-1-flash": { id: "gemini-3-1-flash", name: "Gemini 3.1 Flash", limit: { context: 1000000, output: 32768 }, tool_call: false, attachment: true },
    "perplexity-sonar": { id: "perplexity-sonar", name: "Perplexity Sonar", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false }
  },
  methods: () => [{ type: "anonymous", label: "Research-only placeholder; no automated chat" }],
  credentialOf: () => ({ kind: "anonymous", value: "anonymous" }),
  async session() { return "anonymous" },
  async chat() {
    throw new Error("PROTOCOL_UNKNOWN: AskAI.free has no verified public chat protocol. No request was sent.")
  }
}
