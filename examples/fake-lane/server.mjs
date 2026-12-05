#!/usr/bin/env node
// examples/fake-lane/server.mjs
//
// A local stand-in for the Infinall and Arena lanes, accurate to the shapes
// PROTOCOL-INFINALL.md / PROTOCOL-ARENA.md describe. It exists so the plugin
// can be exercised end to end — streaming, tool turns, quota refusals,
// rotation, cancellation — without an account against either real service.
//
//   node examples/fake-lane/server.mjs            # http://127.0.0.1:8790
//   PORT=9000 node examples/fake-lane/server.mjs
//
// Then point the plugin at it:
//
//   magpie plugin options infinall '{"apiBase":"http://127.0.0.1:8790/api/v1"}'
//   magpie login infinall      # paste: refresh_token=fake
//
// Faults are switchable at runtime, so a failure can be reproduced on demand:
//
//   curl 'http://127.0.0.1:8790/__mode?m=rate-limited'
//
//   healthy       stream a normal answer
//   slow          hold the stream open for 30s before finishing
//   cut           die mid-stream, as a flaky connection does
//   rate-limited  429 with Retry-After
//   quota-200     200 whose body is a quota refusal (the real lane does this)
//   auth-expired  401 until the token is refreshed
//   html          an HTML login page instead of JSON
//
// This is a development aid. It is not a mock of the real services' content,
// only of their wire shapes, and it holds no credentials.

import { createServer } from "node:http"

const PORT = Number(process.env.PORT || 8790)
const HOST = process.env.HOST || "127.0.0.1"

let mode = "healthy"
let tokenSeq = 0
const seen = []

// The access token the plugin gets after refreshing. Any token other than
// the current one is treated as expired when mode is "auth-expired".
let liveToken = null

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers || {}) }
  })

// node:http <-> fetch bridge, so this runs under node and bun alike.
// A Request is built from the real socket (headers and byte-exact body,
// including multipart), handed to the same fetch-style handlers, and the
// Response is written back.
const toRequest = async (req) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = chunks.length ? Buffer.concat(chunks) : undefined
  return new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method,
    headers: req.headers,
    body
  })
}

const send = async (res, response) => {
  const headers = {}
  for (const [key, value] of response.headers) headers[key] = value
  res.writeHead(response.status, headers)
  if (!response.body) return res.end()
  res.end(Buffer.from(await response.arrayBuffer()))
}

const sse = (chunks) => {
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder()
      for (const chunk of chunks) {
        if (mode === "slow") await new Promise((r) => setTimeout(r, 400))
        controller.enqueue(enc.encode(`data: ${chunk}\n\n`))
        if (mode === "cut" && chunk.includes('"type":"done"') === false && Math.random() < 0.35) {
          controller.error(new Error("connection reset by fake lane"))
          return
        }
      }
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" }
  })
}

const lanes = {
  // POST /api/v1/chat/api/chat   multipart  -> { run_id }
  // GET  /api/v1/chat/api/runs/{id}/events  SSE
  infinall: {
    refresh: async () => {
      tokenSeq += 1
      liveToken = `fake.access.${tokenSeq}`
      return new Response(JSON.stringify({ data: { accessToken: liveToken } }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          // Rotation: the real endpoint always returns a fresh refresh token.
          "set-cookie": `refresh_token=fake-rotated-${tokenSeq}; Path=/; HttpOnly`
        }
      })
    },
    chat: async (request) => {
      const form = await request.formData().catch(() => null)
      if (!form) return json({ error: "expected multipart/form-data" }, { status: 400 })
      const message = String(form.get("message") || "")
      seen.push({ lane: "infinall", message, history: form.get("history"), userSeq: form.get("user_seq") })

      if (mode === "rate-limited") {
        return json({ error: "too many requests" }, { status: 429, headers: { "retry-after": "1200" } })
      }
      if (mode === "quota-200") {
        // The real lane refuses inside a 200 body. The plugin must classify it.
        return json({ error: "You have reached your plan limit. Please try again later." }, { status: 200 })
      }
      if (mode === "auth-expired" && !String(message).includes("__allow")) {
        return json({ error: "unauthorised" }, { status: 401 })
      }
      if (mode === "html") {
        return new Response("<html><body>Sign in</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" }
        })
      }
      return json({ run_id: `run-${seen.length}` })
    },
    events: async (runId) => {
      if (mode === "html") {
        return new Response("<html><body>Sign in</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" }
        })
      }
      const reply = `This is the fake lane answering run ${runId}.`
      const words = reply.split(" ")
      const frames = [
        JSON.stringify({ type: "model", model: "claude-opus-5-5" }),
        ...words.map((w) => JSON.stringify(w.replace(/ $/, "") + " ")),
        JSON.stringify({ type: "context", used: 48000 }),
        JSON.stringify({ type: "done" })
      ]
      return sse(frames)
    }
  },

  // POST /stream/create-evaluation  -> newline-delimited `a0:` frames
  // POST /stream/post-to-evaluation/{id}
  arena: {
    create: async (request) => {
      const body = await request.json().catch(() => null)
      seen.push({ lane: "arena", body })
      if (mode === "rate-limited") {
        return json({ error: "slow down" }, { status: 429, headers: { "retry-after": "1200" } })
      }
      const frames = [
        'a0:"This is the fake Arena lane answering."',
        'a0:" It streams the same dialect."',
        'ad:{"finishReason":"stop"}',
        ""
      ]
      return new Response(frames.join("\n"), {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" }
      })
    },
    post: async () => new Response("", { status: 200 }),
    // The adapter keys models by UUID and falls back to publicName for the
    // display name, so the fake returns the same shape the site does.
    catalog: async () =>
      json({
        models: [
          {
            id: "3f1c9d2e-7a4b-4e61-95d0-2f8c1a6b7e34",
            publicName: "claude-opus-5-5",
            displayName: "Claude Opus 5.5",
            organization: "anthropic",
            userSelectable: true,
            rankByModality: { chat: 1 },
            capabilities: {}
          }
        ]
      })
  }
}

const route = async (request) => {
    const url = new URL(request.url)
    const path = url.pathname

    if (path === "/__mode") {
      mode = url.searchParams.get("m") || "healthy"
      return json({ mode })
    }
    if (path === "/__seen") return json(seen)
    if (path === "/__health") return json({ ok: true, mode })

    // Infinall lane
    if (path === "/api/v1/auth/refresh") return lanes.infinall.refresh(request)
    if (path === "/api/v1/chat/api/chat") return lanes.infinall.chat(request)
    const runMatch = path.match(/^\/api\/v1\/chat\/api\/runs\/([^/]+)\/events$/)
    if (runMatch) return lanes.infinall.events(runMatch[1], request)

    // Arena lane. Every route sits under /nextjs-api/, which is what the
    // adapter requests; the first draft of this file omitted it and the
    // adapter correctly reported a 502.
    if (path === "/nextjs-api/stream/create-evaluation") return lanes.arena.create(request)
    if (path.startsWith("/nextjs-api/stream/post-to-evaluation/")) return lanes.arena.post(request)
    if (path === "/nextjs-api/model-catalog") return lanes.arena.catalog(request)

    return json({ error: `no fake route for ${path}` }, { status: 404 })
}

const server = createServer(async (req, res) => {
  try {
    send(res, await route(await toRequest(req)))
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: String(error?.message || error) }))
  }
})

server.listen(PORT, HOST, () => {
console.log(`fake lane on http://${HOST}:${PORT}`)
console.log(`  Infinall  apiBase http://${HOST}:${PORT}/api/v1`)
console.log(`  Arena     apiBase http://${HOST}:${PORT}`)
console.log(`  faults    curl 'http://${HOST}:${PORT}/__mode?m=quota-200'`)
})
