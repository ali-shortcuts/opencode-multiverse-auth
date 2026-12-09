import { openBrowser } from "../auth/browser.mjs"

export function makeBrowserHandoffAdapter({ id, label, url, notice, actionId = `${id}-open-browser`, actions = [] }) {
  return {
    id,
    label,
    sdk: "@ai-sdk/openai-compatible",
    bridge: false,
    kind: "browser-handoff",
    executable: false,
    defaults: {
      apiBase: url,
      modelsPath: "",
      chatPath: "/chat/completions",
      timeoutMs: 1,
      vault: false,
      authScheme: "none"
    },
    notice,
    fallbackModels: {},
    modelDefaults: {},
    methods: () => [{ type: "anonymous", label: "Browser handoff (no automated chat)" }],
    credentialOf: () => ({ kind: "anonymous", value: "anonymous" }),
    actions: [{ id: actionId, label: `Open ${label} in browser` }, ...actions],
    async chat() {
      return Response.json({
        error: { code: "BROWSER_ONLY", message: `${label} is available only through the browser handoff.` }
      }, { status: 501 })
    },
    async action(name) {
      if (name !== actionId) return { ok: false, message: `Unknown action: ${name}` }
      try {
        await openBrowser(url)
        return { ok: true, url, message: `Browser launch requested for ${url}.` }
      } catch {
        return { ok: false, url, message: `Could not launch a browser. Open ${url} manually.` }
      }
    }
  }
}
