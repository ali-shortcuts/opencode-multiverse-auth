import { makeBrowserHandoffAdapter } from "./browser-handoff.mjs"

export const duckaiAdapter = makeBrowserHandoffAdapter({
  id: "duckai",
  label: "Duck.ai",
  url: "https://duck.ai/",
  actionId: "duckai-browser",
  notice: "Duck.ai is browser-only. The plugin does not automate requests or bypass anti-bot safeguards."
})
