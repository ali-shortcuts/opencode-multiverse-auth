import { makeBrowserHandoffAdapter } from "./browser-handoff.mjs"

export const askaiAdapter = {
  ...makeBrowserHandoffAdapter({
    id: "askai",
    label: "AskAI.free (browser-only)",
    url: "https://askai.free/",
    notice: "AskAI web chat is browser-only; use AskAI API for the documented Pro/Max integration."
  }),
  deprecated: true,
  actions: [{ id: "askai-open-browser", label: "Open AskAI.free in browser" }]
}
