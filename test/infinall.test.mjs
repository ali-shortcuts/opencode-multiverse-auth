import { describe, expect, test } from "bun:test"
import { InfinallAuthPlugin, _internal } from "../index.mjs"
import { splitMessages } from "../src/adapters/infinall.mjs"

const BASE = "https://api.infinall.test/api/v1"

function sseResponse(lines) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(lines.join("\n") + "\n\n"))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  })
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

describe("infinall provider", () => {
  test("registers fallback models", async () => {
    const hooks = await InfinallAuthPlugin({}, {})
    const config = {}
    await hooks.config(config)

    expect(config.provider.infinall.name).toBe("Infinall")
    expect(config.provider.infinall.models["claude-opus-5-5"]).toBeDefined()
  })

  test("reads apiBase from options", async () => {
    const hooks = await InfinallAuthPlugin({}, { apiBase: "https://mirror.example/api/v2" })
    const config = {}
    await hooks.config(config)

    expect(config.provider.infinall.api).toBe("https://mirror.example/api/v2")
  })

  test("offers the refresh_token paste method", async () => {
    const hooks = await InfinallAuthPlugin({}, {})
    // Two methods now: the browser sign-in first (the default), the paste
    // method second (the fallback). The paste method is unchanged.
    expect(hooks.auth.methods).toHaveLength(2)
    expect(hooks.auth.methods[0].type).toBe("oauth")
    expect(hooks.auth.methods[0].label).toContain("browser")
    expect(typeof hooks.auth.methods[0].authorize).toBe("function")
    expect(hooks.auth.methods[1].label).toContain("refresh_token")
    expect(hooks.auth.methods[1].authorize).toBeUndefined()
  })

  test("credentialOf accepts every paste format users send", () => {
    const credentialOf = _internal.infinallAdapter.credentialOf

    expect(credentialOf({ type: "api", key: " rt_raw_123456789 " }))
      .toEqual({ kind: "refresh", value: "rt_raw_123456789" })

    expect(credentialOf({ type: "api", key: "refresh_token=rt_cookie_1234; other=x" }))
      .toEqual({ kind: "refresh", value: "rt_cookie_1234" })

    expect(credentialOf({ type: "api", key: JSON.stringify({ cookies: { refresh_token: "rt_json_1234" } }) }))
      .toEqual({ kind: "refresh", value: "rt_json_1234" })

    expect(credentialOf({ type: "api", key: JSON.stringify([{ name: "session", value: "x" }, { name: "refresh_token", value: "rt_arr_1234" }]) }))
      .toEqual({ kind: "refresh", value: "rt_arr_1234" })

    // A JWT-looking value is honoured as a direct access token.
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTl9.sig"
    expect(credentialOf({ type: "api", key: jwt })).toEqual({ kind: "access", value: jwt })

    expect(credentialOf({ type: "api", key: "not=a=valid;pair" })).toBeNull()
    expect(credentialOf(null)).toBeNull()
  })

  test("loader rejects an empty credential", async () => {
    const hooks = await InfinallAuthPlugin({}, {})
    await expect(
      hooks.auth.loader(async () => ({ type: "api", key: "   " }))
    ).rejects.toThrow(/credential/i)
  })

  test("chat bridge: refresh -> multipart chat -> events -> OpenAI SSE", async () => {
    const calls = []
    const original = globalThis.fetch

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      calls.push({ path: url.pathname, method: init.method || "GET", init })

      if (url.pathname.endsWith("/auth/refresh")) {
        expect(new Headers(init.headers).get("cookie")).toBe("refresh_token=rt_live_123456")
        return new Response(JSON.stringify({ data: { accessToken: "acc_live_1" } }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "refresh_token=rt_rotated_1; Path=/; HttpOnly"
          }
        })
      }

      if (url.pathname.endsWith("/chat/api/chat")) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer acc_live_1")
        const form = init.body
        expect(form).toBeInstanceOf(FormData)
        expect(form.get("message")).toBe("second question")
        expect(form.get("model")).toBe("claude-opus-5-5")
        expect(form.get("user_seq")).toBe("1")
        expect(form.get("title")).toMatch(/^OpenCode \/ Magpie · [a-f0-9]{8}$/)
        expect(form.get("doc_ids")).toBe("[]")
        expect(form.get("conversation_id").startsWith("conversation-")).toBe(true)
        const history = JSON.parse(form.get("history"))
        expect(history[0].role).toBe("user")
        expect(history[0].content).toContain("Be terse")
        expect(history[1]).toEqual({ role: "assistant", content: "first answer" })
        return new Response(JSON.stringify({ run_id: "run_9" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }

      if (url.pathname.endsWith("/chat/api/runs/run_9/events")) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer acc_live_1")
        expect(url.searchParams.get("after")).toBe("0")
        return sseResponse([
          'data: "Hello"',
          'data: " from Infinall"',
          'data: {"type":"model","model":"routed-claude"}',
          'data: {"type":"context","used":42}',
          "data: [DONE]\n\n"
        ])
      }

      throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
    }

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "rt_live_123456"
      }))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          messages: [
            { role: "system", content: "Be terse" },
            { role: "user", content: "first question" },
            { role: "assistant", content: "first answer" },
            { role: "user", content: "second question" }
          ]
        })
      })

      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/event-stream")

      const joined = await readAll(res)
      expect(joined).toContain("Hello")
      expect(joined).toContain(" from Infinall")
      expect(joined).toContain("routed-claude")
      expect(joined).toContain('"finish_reason":"stop"')
      expect(joined).toContain("[DONE]")

      // The refresh single-flight collapses warm-up + first chat into one
      // token exchange.
      expect(calls.filter((c) => c.path.endsWith("/auth/refresh"))).toHaveLength(1)
    } finally {
      globalThis.fetch = original
    }
  })

  test("401 does not replay chat; the next caller request refreshes the session", async () => {
    let refreshCount = 0
    let chatCount = 0
    const original = globalThis.fetch

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))

      if (url.pathname.endsWith("/auth/refresh")) {
        refreshCount += 1
        return new Response(JSON.stringify({ data: { accessToken: `acc_v${refreshCount}` } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }

      if (url.pathname.endsWith("/chat/api/chat")) {
        chatCount += 1
        const auth = new Headers(init.headers).get("authorization")
        if (chatCount === 1) {
          expect(auth).toBe("Bearer acc_v1")
          return new Response("expired", { status: 401 })
        }
        expect(auth).toBe("Bearer acc_v2")
        return new Response(JSON.stringify({ run_id: `run_${chatCount}` }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }

      if (url.pathname.includes("/chat/api/runs/")) {
        return sseResponse(['data: "ok"', "data: [DONE]\n\n"])
      }

      throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
    }

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
      const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_retry_123456" }))

      const send = () => loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: "hi" }]
        })
      })

      const res = await send()
      expect(res.status).toBe(401)
      expect((await res.json()).error.code).toBe("AUTH_EXPIRED")
      expect(chatCount).toBe(1)
      const next = await send()
      expect(next.status).toBe(200)
      await next.text()
      expect(refreshCount).toBe(2)
      expect(chatCount).toBe(2)
    } finally {
      globalThis.fetch = original
    }
  })

  test("tool turns collect the transcript and emit tool_calls", async () => {
    const original = globalThis.fetch

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))

      if (url.pathname.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ data: { accessToken: "acc_tool" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }

      if (url.pathname.endsWith("/chat/api/chat")) {
        const form = init.body
        expect(form.get("history")).toBe("[]")
        return new Response(JSON.stringify({ run_id: "run_tool" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }

      if (url.pathname.includes("/chat/api/runs/run_tool/events")) {
        return sseResponse([
          'data: "Checking the weather.\\n```json\\n{\\"status\\":\\"need_tool\\",\\"calls\\":[{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"Tehran\\"}}]}\\n```"',
          "data: [DONE]\n\n"
        ])
      }

      throw new Error(`unexpected fetch ${init.method} ${url.pathname}`)
    }

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
      const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_tool_1234567" }))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          messages: [{ role: "user", content: "What is the weather?" }],
          tools: [
            {
              type: "function",
              function: {
                name: "get_weather",
                description: "Reads the current weather",
                parameters: {
                  type: "object",
                  properties: { city: { type: "string" } },
                  required: ["city"]
                }
              }
            }
          ]
        })
      })

      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.choices[0].finish_reason).toBe("tool_calls")
      const call = data.choices[0].message.tool_calls[0]
      expect(call.function.name).toBe("get_weather")
      expect(JSON.parse(call.function.arguments)).toEqual({ city: "Tehran" })
      expect(data.choices[0].message.content).toContain("Checking the weather")
    } finally {
      globalThis.fetch = original
    }
  })

  test("a transcript without a user message answers 400", async () => {
    const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_empty_123456" }))

    const res = await loaded.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "x", messages: [{ role: "system", content: "only system" }] })
    })

    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error.message).toContain("user message")
  })

  test("blocks cross-origin chat targets", async () => {
    const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "rt_origin_123456" }))

    // The bridge fetch serves its own lane only: a magpie-facing request
    // aimed at another origin is refused with a structured error and never
    // proxied anywhere.
    const res = await loaded.fetch("https://attacker.example/chat/completions", {
      method: "POST",
      body: "{}"
    })
    expect(res.status).toBe(403)
    const data = await res.json()
    expect(data.error.message).toContain("unexpected origin")
  })

  test("two accounts never share bridge state", async () => {
    const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
    const a = await hooks.auth.loader(async () => ({ type: "api", key: "rt_acct_a_123456" }))
    const b = await hooks.auth.loader(async () => ({ type: "api", key: "rt_acct_b_123456" }))

    expect(a.fetch).not.toBe(b.fetch)
  })

  test("usage stays honest when the lane has no usage endpoint", async () => {
    const hooks = await InfinallAuthPlugin({}, {})
    const usage = await hooks.auth.usage(async () => ({ type: "api", key: "rt_usage_123456" }))

    expect(usage.plan).toBe("Infinall")
    expect(usage.windows).toEqual([])
  })

  test("refresh-session action rotates, and auth.refresh persists it", async () => {
    const original = globalThis.fetch

    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ data: { accessToken: "acc_rot" } }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "refresh_token=rt_rotated_NEW; Path=/; HttpOnly"
          }
        })
      }
      throw new Error(`unexpected fetch ${url.pathname}`)
    }

    try {
      const hooks = await InfinallAuthPlugin({}, { apiBase: BASE })
      const auth = { type: "api", key: "rt_before_123456" }
      await hooks.auth.loader(async () => auth)

      const action = await hooks.auth.action("refresh-session", async () => auth)
      expect(action.ok).toBe(true)

      const updated = await hooks.auth.refresh({ ...auth })
      expect(updated.key).toBe("rt_rotated_NEW")
    } finally {
      globalThis.fetch = original
    }
  })

  test("unknown action is named", async () => {
    const hooks = await InfinallAuthPlugin({}, {})
    const result = await hooks.auth.action("fly-to-mars", async () => null)

    expect(result.ok).toBe(false)
    expect(result.message).toContain("fly-to-mars")
  })
})

describe("infinall transcript shaping", () => {
  test("system folds into the first user turn; tools label results", () => {
    const split = splitMessages(
      [
        { role: "system", content: "Be terse" },
        { role: "user", content: "run the tool" },
        { role: "assistant", content: "", tool_calls: [
          { id: "call_1", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }
        ] },
        { role: "tool", tool_call_id: "call_1", content: "the answer" },
        { role: "user", content: "thanks, continue" }
      ],
      "Tool convention text"
    )

    expect(split.message).toBe("thanks, continue")
    expect(split.userSeq).toBe(2)
    expect(split.title).toBe("run the tool")
    expect(split.history[0].content).toContain("Tool convention text")
    expect(split.history[0].content).toContain("Be terse")
    expect(split.history[2].role).toBe("user")
    expect(split.history[2].content).toContain("[Tool result for lookup]")
    expect(split.history[1].content).toBe("[Previous tool use: lookup]")
    expect(JSON.stringify(split)).not.toContain('"q"')
  })

  test("history strips a legacy assistant echo without stripping ordinary prose or tool results", () => {
    const split = splitMessages([
      { role: "user", content: "Continue the task" },
      { role: "assistant", content: '[Called runner({"code":"old-wire-arguments"})]' },
      { role: "assistant", content: "I inspected the summary.", tool_calls: [
        { id: "result-1", function: { name: "inspect", arguments: '{"private":"not-for-history"}' } }
      ] },
      { role: "tool", tool_call_id: "result-1", content: "The summary has three items." }
    ])
    expect(split.history[1]).toEqual({ role: "assistant", content: "[Previous tool use]" })
    expect(split.history[2].content).toBe("I inspected the summary.\n[Previous tool use: inspect]")
    expect(split.message).toBe("[Tool result for inspect]:\nThe summary has three items.")
    expect(JSON.stringify(split)).not.toContain("old-wire-arguments")
    expect(JSON.stringify(split)).not.toContain("not-for-history")
  })

  test("title truncates at 60 runes", () => {
    const split = splitMessages([{ role: "user", content: "x".repeat(200) }])
    expect([...split.title].length).toBe(60)
  })

  test("returns null when only system messages exist", () => {
    expect(splitMessages([{ role: "system", content: "hi" }])).toBeNull()
  })
})
