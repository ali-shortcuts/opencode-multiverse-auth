import { openBrowser } from "./browser.mjs"

const DUCK_AI_URL = "https://duck.ai/"

// Manual navigation only. Do not forward the selected text, conversation,
// credential or model, even if the host action supplies a payload.
export async function openDuckAiBrowser(open = openBrowser) {
  try {
    await open(DUCK_AI_URL)
    return {
      ok: true,
      url: DUCK_AI_URL,
      message: `Browser launch requested. If no tab appears, open ${DUCK_AI_URL}. Use Duck.ai directly in the browser; no plugin data was sent.`
    }
  } catch {
    return {
      ok: false,
      url: DUCK_AI_URL,
      message: `Could not launch a browser. Open ${DUCK_AI_URL} manually; no plugin sign-in is needed.`
    }
  }
}
