import { describe, expect, test } from "bun:test"
import { ArenaAuthPlugin, InfinallAuthPlugin, _internal } from "../index.mjs"
import { officialAdapter } from "./harness/official-adapter.mjs"

const Official = _internal.defineProvider(officialAdapter)

// Real loopback HTTP server: proves each lane works against an actual HTTP
// endpoint speaking its site's protocol, not only against mocked fetch.
function startServer(routes) {
  const hits = new Map()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const key = `${req.method} ${url.pathname}`
      hits.set(key, (hits.get(key) || 0) + 1)
      // Exact route first, then any "METHOD /prefix*" rule.
      let route = routes[key]
      if (!route) {
        for (const [pattern, handler] of Object.entries(routes)) {
          if (pattern.endsWith("*") && key.startsWith(pattern.slice(0, -1))) {
            route = handler
            break
          }
        }
      }
      if (!route) return new Response("not found", { status: 404 })
      return route(req, url)
    }
  })
  const origin = new URL(server.url).origin
  return { origin, hits, stop: () => server.stop(true) }
}

function sse(lines) {
  const enc = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(lines.join("\n") + "\n\n"))
        c.close()
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  )
}

async function readAll(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  return text
}

describe("integration: infinall lane over a real server", () => {
  test("refresh -> multipart chat -> events, end to end with rotation", async () => {
    let rotated = null
    let formSeen = null
    let bearerChat = null
    const enc = new TextEncoder()

    const { origin, stop } = startServer({
      "POST /api/v1/auth/refresh": async (req) => {
        rotated = req.headers.get("cookie")
        return new Response(JSON.stringify({ data: { accessToken: "acc-loop-1" } }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "refresh_token=rt-rotated-loop; Path=/; HttpOnly"
          }
        })
      },
      "POST /api/v1/chat/api/chat": async (req) => {
        bearerChat = req.headers.get("authorization")
        formSeen = await req.formData()
        return Response.json({ run_id: "run-loop-1" })
      },
      "GET /api/v1/chat/api/runs/run-loop-1/events": async () => {
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('data: "Loop answer"\n\n'))
              c.enqueue(enc.encode('data: {"type":"model","model":"routed-loop"}\n\n'))
              c.enqueue(enc.encode("data: [DONE]\n\n"))
              c.close()
            }
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } }
        )
      }
    })

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: `${origin}/api/v1` })
      const auth = { type: "api", key: "rt-loop-credential-1" }
      const loaded = await hooks.auth.loader(async () => auth)

      const res = await loaded.fetch(`${origin}/api/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: "hello loop" }]
        })
      })

      expect(res.status).toBe(200)
      const joined = await readAll(res)
      expect(joined).toContain("Loop answer")
      expect(joined).toContain("routed-loop")

      expect(rotated).toBe("refresh_token=rt-loop-credential-1")
      expect(bearerChat).toBe("Bearer acc-loop-1")
      expect(formSeen.get("message")).toBe("hello loop")
      expect(formSeen.get("model")).toBe("claude-opus-5-5")

      // Rotation persistence rides the refresh hook.
      const updated = await hooks.auth.refresh({ ...auth })
      expect(updated.key).toBe("rt-rotated-loop")
    } finally {
      stop()
    }
  })

  test("non-stream chat collects the full answer as chat.completion", async () => {
    const enc = new TextEncoder()
    const { origin, stop } = startServer({
      "POST /api/v1/auth/refresh": () =>
        Response.json({ data: { accessToken: "acc-loop-2" } }),
      "POST /api/v1/chat/api/chat": () => Response.json({ run_id: "run-loop-2" }),
      "GET /api/v1/chat/api/runs/run-loop-2/events": () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('data: "part one "\n\n'))
              c.enqueue(enc.encode('data: "part two"\n\n'))
              c.enqueue(enc.encode('data: {"type":"context","used":7}\n\n'))
              c.enqueue(enc.encode("data: [DONE]\n\n"))
              c.close()
            }
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } }
        )
    })

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: `${origin}/api/v1` })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "rt-loop-collect-123"
      }))

      const res = await loaded.fetch(`${origin}/api/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: "collect" }],
          stream: false
        })
      })

      // The bridge always streams its own SSE; the client asked upstream for
      // no special mode — the chunks still arrive as OpenAI SSE.
      expect(res.status).toBe(200)
      const joined = await readAll(res)
      expect(joined).toContain("part one ")
      expect(joined).toContain("part two")
      expect(joined).toContain("[DONE]")
    } finally {
      stop()
    }
  })
})

describe("integration: arena lane over a real server", () => {
  const UUID = "01a1c1ad-c7fd-71bb-ae40-b95422610e18"

  function buildArenaServer(capture) {
    return startServer({
      "POST /nextjs-api/sign-in/email": async (req) => {
        capture.signInBody = await req.json()
        const headers = new Headers({ "content-type": "application/json" })
        headers.append("set-cookie", "arena-auth-prod-v1=base64-loop-session-cookie; Path=/; HttpOnly")
        return Response.json({ success: true, user: { emailConfirmed: true } }, { headers })
      },
      "GET /nextjs-api/model-catalog": () =>
        Response.json({
          models: [
            {
              id: UUID,
              displayName: "claude-haiku-5.5-high",
              userSelectable: true,
              rankByModality: { chat: 139 },
              capabilities: { inputCapabilities: { text: true } }
            }
          ]
        }),
      "POST /nextjs-api/stream/create-evaluation": async (req) => {
        capture.created = {
          contentType: req.headers.get("content-type"),
          cookie: req.headers.get("cookie"),
          origin: req.headers.get("origin"),
          payload: await req.text()
        }
        return sse([
          'a0:"Arena loop answer"',
          'ad:{"finishReason":"stop"}'
        ])
      },
      "POST /nextjs-api/stream/post-to-evaluation/*": async (req, url) => {
        capture.followUp = {
          path: url.pathname,
          payload: await req.text()
        }
        return sse(['a0:"Arena loop follow-up"', 'ad:{"finishReason":"stop"}'])
      }
    })
  }

  test("email login -> catalogue -> create-evaluation, end to end", async () => {
    const capture = {}
    const { origin, stop } = buildArenaServer(capture)

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: origin, allowMissingRecaptcha: true })
      const auth = { type: "api", key: "coder@loop.test:loop-secret" }
      const loaded = await hooks.auth.loader(async () => auth)
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${origin}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-haiku-5.5-high",
          messages: [
            { role: "system", content: "Be terse" },
            { role: "user", content: "hello arena" }
          ]
        })
      })

      expect(res.status).toBe(200)
      const joined = await readAll(res)
      expect(joined).toContain("Arena loop answer")

      expect(capture.signInBody).toEqual({
        email: "coder@loop.test",
        password: "loop-secret",
        shouldLinkHistory: true
      })
      expect(capture.created.contentType).toBe("text/plain;charset=UTF-8")
      expect(capture.created.origin).toBe(origin)
      expect(capture.created.cookie).toContain("arena-auth-prod-v1=base64-loop-session-cookie")

      const payload = JSON.parse(capture.created.payload)
      expect(payload.mode).toBe("direct-battle")
      expect(payload.modelAId).toBe(UUID)
      expect(payload.userMessage.content).toContain("Be terse")
      expect(payload.userMessage.content).toContain("hello arena")
    } finally {
      stop()
    }
  })

  test("follow-up turns hit post-to-evaluation with only the new tail", async () => {
    const capture = {}
    const { origin, stop } = buildArenaServer(capture)

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: origin, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api", key: "base64-loop-cookie-for-followup"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const call = (messages) =>
        loaded.fetch(`${origin}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: UUID, messages })
        })

      await call([{ role: "user", content: "first" }])
      await call([
        { role: "user", content: "first" },
        { role: "assistant", content: "Arena loop answer" },
        { role: "user", content: "second" }
      ])

      expect(capture.followUp).toBeDefined()
      const payload = JSON.parse(capture.followUp.payload)
      expect(payload.userMessage.content).toBe("second")
      expect(payload.mode).toBeUndefined()
    } finally {
      stop()
    }
  })
})

describe("integration: official-adapter machinery over a real server", () => {
  test("signed chat request reaches a real server", async () => {
    let authHeader = null
    let requestId = null

    const { origin, stop } = startServer({
      "POST /v1/chat/completions": async (req) => {
        authHeader = req.headers.get("authorization")
        requestId = req.headers.get("x-request-id")
        return Response.json({ id: "chat-1", choices: [{ message: { role: "assistant", content: "ok" } }] })
      }
    })

    try {
      const base = `${origin}/v1`
      const hooks = await Official({}, { apiBase: base, maxRetries: 0 })
      const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "official_e2e_123456" }))

      const res = await loaded.fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "fable-5.2", messages: [{ role: "user", content: "ping" }] })
      })

      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.id).toBe("chat-1")
      expect(authHeader).toBe("Bearer official_e2e_123456")
      expect(requestId).toBeTruthy()
    } finally {
      stop()
    }
  })

  test("usage windows are read from a real server", async () => {
    const { origin, stop } = startServer({
      "GET /v1/usage": () =>
        Response.json({
          plan: "Loop Pro",
          percent: 55,
          resets_at: new Date(Date.now() + 3600_000).toISOString(),
          span_seconds: 86400
        })
    })

    try {
      const hooks = await Official({}, { apiBase: `${origin}/v1` })
      const usage = await hooks.auth.usage(async () => ({ type: "api", key: "official_usage_12345" }))

      expect(usage.plan).toBe("Loop Pro")
      expect(usage.windows[0].used).toBe(55)
    } finally {
      stop()
    }
  })

  test("OAuth refresh flow works against a token endpoint", async () => {
    let seen = null
    const { origin, stop } = startServer({
      "POST /v1/oauth/token": async (req) => {
        seen = await req.formData()
        return Response.json({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600
        })
      }
    })

    try {
      const hooks = await Official({}, { apiBase: `${origin}/v1` })
      const updated = await hooks.auth.refresh({
        type: "oauth",
        access: "old",
        refresh: "old-refresh",
        expires: Date.now() - 1000
      })

      expect(updated.access).toBe("new-access")
      expect(updated.refresh).toBe("new-refresh")
      expect(seen.get("grant_type")).toBe("refresh_token")
    } finally {
      stop()
    }
  })

  test("clear-cache action forces models to be read again", async () => {
    let modelReads = 0
    const { origin, stop } = startServer({
      "GET /v1/models": () => {
        modelReads += 1
        return Response.json({
          data: [{ id: "loop-model", name: "Loop Model", context_window: 128000 }]
        })
      }
    })

    try {
      const hooks = await Official({}, { apiBase: `${origin}/v1`, modelsTtlMs: 60_000 })
      const auth = { type: "api", key: "official_cache_123456" }

      await hooks.provider.models({}, { auth })
      expect(modelReads).toBe(1)

      await hooks.auth.action("clear-cache", async () => auth)
      await hooks.provider.models({}, { auth })
      expect(modelReads).toBe(2)
    } finally {
      stop()
    }
  })
})
