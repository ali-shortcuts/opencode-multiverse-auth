// Standalone fake provider for sandbox testing with the real magpie CLI:
//
//   bun test/harness/run.mjs &
//   HOME="$PWD/.sandbox" magpie plugin add "$PWD"
//   HOME="$PWD/.sandbox" magpie plugin login infinall   # any 16-char string
//   HOME="$PWD/.sandbox" magpie provider test infinall
//
// Switch fault modes while it runs:
//   curl "http://127.0.0.1:8787/__mode?m=rate-limited"

import { startFakeProvider } from "./fake-provider.mjs"

const harness = startFakeProvider({ port: 8787 })

console.log(`fake provider on ${harness.url}`)
console.log("modes: healthy, html, rate-limited, down, unauthorised,")
console.log("       slow, garbage, redirect, empty-models, cut-stream")
console.log("switch with: curl \"http://127.0.0.1:8787/__mode?m=<mode>\"")
console.log("press Ctrl+C to stop")
