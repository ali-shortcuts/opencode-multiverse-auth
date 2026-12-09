export const duckaiAdapter = {
  id: "duckai",
  label: "Duck.ai (browser-only)",
  sdk: "@ai-sdk/openai-compatible",
  bridge: true,
  webSession: false,
  defaults: {
    apiBase: "https://duck.ai",
    modelsPath: "",
    chatPath: "/chat/completions",
    timeoutMs: 30000,
    vault: false
  },
  notice: "Duck.ai is available anonymously in the browser. Automated querying is not supported by DuckDuckGo's terms, so this provider only opens the browser.",
  fallbackModels: {
    "gpt-6-luna": { id: "gpt-6-luna", name: "GPT-6 Luna", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false },
    "gpt-5.4-mini": { id: "gpt-5.4-mini", name: "GPT-5.4 Mini", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false },
    "claude-haiku-4-5": { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", limit: { context: 200000, output: 8192 }, tool_call: false, attachment: false },
    "mistral-small-2603": { id: "mistral-small-2603", name: "Mistral Small", limit: { context: 128000, output: 8192 }, tool_call: false, attachment: false },
    "tinfoil/gpt-oss-120b": { id: "tinfoil/gpt-oss-120b", name: "GPT OSS 120B", limit: { context: 128000, output: 16384 }, tool_call: false, attachment: false },
    "tinfoil/gemma4-31b": { id: "tinfoil/gemma4-31b", name: "Gemma 4 31B", limit: { context: 256000, output: 16384 }, tool_call: false, attachment: false }
  },
  methods: () => [{ type: "anonymous", label: "No sign-in required (browser handoff)" }],
  credentialOf: () => ({ kind: "anonymous", value: "anonymous" }),
  async session() { return "anonymous" },
  async chat() {
    throw new Error("BROWSER_ONLY: Duck.ai must be used in the browser. The plugin does not automate Duck.ai requests or bypass its anti-bot safeguards.")
  }
}
