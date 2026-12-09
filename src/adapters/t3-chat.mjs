import { makeBrowserHandoffAdapter } from "./browser-handoff.mjs"

export const t3ChatAdapter = makeBrowserHandoffAdapter({
  id: "t3-chat",
  label: "T3 Chat",
  url: "https://t3.chat/",
  notice: "T3 Chat has no verified public API. Only browser handoff is supported."
})
