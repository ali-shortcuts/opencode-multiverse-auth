// Standalone fake web lanes for sandbox testing with the real magpie CLI:
//
//   bun test/harness/run-bridge.mjs &
//   HOME="$PWD/.sandbox" magpie plugin add "$PWD"
//   HOME="$PWD/.sandbox" magpie plugin login infinall   # any refresh token string
//   HOME="$PWD/.sandbox" magpie plugin options arena '{ "allowMissingRecaptcha": true }'
//   HOME="$PWD/.sandbox" magpie plugin login arena      # any cookie string, or "you@example.com:pw"
//   HOME="$PWD/.sandbox" magpie provider test infinall
//   HOME="$PWD/.sandbox" magpie provider test arena
//
// Both lanes answer on 127.0.0.1 with the exact wire shapes of the real
// services (Infinall multipart + run events, arena.ai Next.js streams), so
// the whole bridge path — credential paste, session lifecycle, translation,
// OpenAI SSE out — is exercised without touching the real sites.

import { InfinallAuthPlugin, ArenaAuthPlugin } from "../../index.mjs"

function sse(lines, { delayMs = 0 } = {}) {
  const enc = new TextEncoder()
  return new Response(
    new ReadableStream({
      async start(c) {
        for (const line of lines) {
          if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
          c.enqueue(enc.encode(line + "\n\n"))
        }
        c.close()
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  )
}

const fakeAccess = "fake-access-token-" + Math.random().toString(36).slice(2)

const infinall = Bun.serve({
  hostname: "127.0.0.1",
  port: 8787,
  async fetch(req) {
    const url = new URL(req.url)

    if (url.pathname === "/__mode") {
      return Response.json({ note: "infinall fake lane", path: url.pathname })
    }

    if (url.pathname.endsWith("/auth/refresh")) {
      return Response.json(
        { data: { accessToken: fakeAccess } },
        {
          headers: {
            "set-cookie": `refresh_token=rotated-${Date.now()}; Path=/; HttpOnly`
          }
        }
      )
    }

    if (url.pathname.endsWith("/chat/api/chat")) {
      const form = await req.formData()
      console.log(`[infinall-fake] chat model=${form.get("model")} message=${JSON.stringify(String(form.get("message")).slice(0, 60))}`)
      return Response.json({ run_id: `run-${Date.now()}` })
    }

    if (url.pathname.includes("/chat/api/runs/")) {
      return sse([
        'data: "Hello from the fake Infinall lane."',
        'data: {"type":"model","model":"claude-opus-5-5"}',
        'data: {"type":"context","used":9}',
        "data: [DONE]"
      ])
    }

    return new Response("not found", { status: 404 })
  }
})

const ARENA_MODEL = "0199face-c7fd-71bb-ae40-b95422610e18"

const arena = Bun.serve({
  hostname: "127.0.0.1",
  port: 8788,
  async fetch(req) {
    const url = new URL(req.url)

    if (url.pathname.endsWith("/nextjs-api/sign-in/email")) {
      const body = await req.json().catch(() => ({}))
      console.log(`[arena-fake] sign-in email=${body.email}`)
      const headers = new Headers({ "content-type": "application/json" })
      headers.append("set-cookie", "arena-auth-prod-v1=base64-fake-session-cookie; Path=/; HttpOnly")
      return Response.json({ success: true, user: { emailConfirmed: true } }, { headers })
    }

    if (url.pathname.endsWith("/nextjs-api/model-catalog")) {
      return Response.json({
        models: [
          {
            id: ARENA_MODEL,
            displayName: "claude-haiku-5.5-high",
            userSelectable: true,
            rankByModality: { chat: 139 },
            capabilities: { inputCapabilities: { text: true, image: true } }
          },
          {
            id: "0199face-c7fd-71bb-ae40-b95422610e19",
            displayName: "mai-image-2.7",
            userSelectable: true,
            rankByModality: { chat: 9007199254740991 }
          }
        ]
      })
    }

    if (url.pathname.endsWith("/nextjs-api/stream/create-evaluation")) {
      const payload = JSON.parse(await req.text())
      console.log(`[arena-fake] create-evaluation model=${payload.modelAId} recaptcha=${payload.recaptchaV3Token ? "yes" : "no"}`)
      return sse(['a0:"Hello from the fake Arena lane."', 'ad:{"finishReason":"stop"}'])
    }

    if (url.pathname.includes("/nextjs-api/stream/post-to-evaluation/")) {
      console.log(`[arena-fake] follow-up ${url.pathname}`)
      return sse(['a0:"Follow-up from the fake Arena lane."', 'ad:{"finishReason":"stop"}'])
    }

    return new Response("not found", { status: 404 })
  }
})

console.log(`fake Infinall lane  : ${infinall.url}/api/v1   (login with any refresh token string)`)
console.log(`fake Arena lane     : ${arena.url}              (login with any cookie string, or "you@example.com:pw")`)
console.log(`arena model id      : ${ARENA_MODEL}`)
console.log("press Ctrl+C to stop")
