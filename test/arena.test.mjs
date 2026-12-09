import { openArenaVerificationBrowser } from "../src/adapters/arena.mjs"
import { describe, expect, test } from "bun:test"
import { ArenaAuthPlugin, _internal } from "../index.mjs"
import { foldPrompt } from "../src/adapters/arena.mjs"

const BASE = "https://arena.test"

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

const UUID = "01a1c1ad-c7fd-71bb-ae40-b95422610e18"
const CATALOGUE = {
  models: [
    {
      id: UUID,
      displayName: "claude-haiku-5.5-high",
      publicName: "claude-haiku-5.5-high",
      userSelectable: true,
      rankByModality: { chat: 139 },
      capabilities: { inputCapabilities: { text: true, image: true } }
    },
    {
      id: "01a0681c-c8f9-71c3-b854-37d0c7086f21",
      displayName: "gemini-4-argon-high",
      userSelectable: true,
      rankByModality: { chat: 2 }
    },
    {
      id: "01a1d8a9-ca03-7fa9-7c3e-812f-891aba9574d1",
      displayName: "mai-image-2.7",
      userSelectable: true,
      rankByModality: { chat: 9007199254740991 }
    },
    {
      id: "019b24bb-5caf-71c3-b854-37d0c7086f21",
      displayName: "Hidden Model",
      userSelectable: false
    }
  ]
}

function installArenaStub({ captures = [], catalogue = CATALOGUE, signIn, evaluation } = {}) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const record = {
      path: url.pathname,
      method: init.method || "GET",
      headers: init.headers ? new Headers(init.headers) : new Headers(),
      body: init.body
    }
    captures.push(record)

    if (url.pathname.endsWith("/nextjs-api/sign-in/email")) {
      if (signIn) return signIn(record)
      const headers = new Headers({ "content-type": "application/json" })
      headers.append("set-cookie", "arena-auth-prod-v1.0=CHUNK_A_part; Path=/; HttpOnly")
      headers.append("set-cookie", "arena-auth-prod-v1.1=CHUNK_B_part; Path=/; HttpOnly")
      headers.append("set-cookie", "provisional_user_id=prov-1; Path=/")
      return new Response(
        JSON.stringify({ success: true, user: { emailConfirmed: true } }),
        { status: 200, headers }
      )
    }

    if (url.pathname.endsWith("/nextjs-api/model-catalog")) {
      return new Response(JSON.stringify(catalogue), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    }

    if (url.pathname.endsWith("/nextjs-api/stream/create-evaluation")) {
      if (evaluation) return evaluation(record)
      return sseResponse([
        'a0:"Hello from Arena"',
        'ag:"thinking quietly"',
        'ad:{"finishReason":"stop"}'
      ])
    }

    if (url.pathname.includes("/nextjs-api/stream/post-to-evaluation/")) {
      return sseResponse(['a0:"Follow-up answer"', 'ad:{"finishReason":"stop"}'])
    }

    throw new Error(`unexpected fetch ${init.method || "GET"} ${url.pathname}`)
  }
  return () => {
    globalThis.fetch = original
  }
}

describe("arena provider", () => {
  test("registers the arena-direct placeholder", async () => {
    const hooks = await ArenaAuthPlugin({}, {})
    const config = {}
    await hooks.config(config)

    expect(config.provider.arena.name).toBe("Arena")
    expect(config.provider.arena.models["arena-direct"]).toBeDefined()
  })

  test("credentialOf accepts email, chunked cookies and JSON exports", () => {
    const credentialOf = _internal.arenaAdapter.credentialOf

    expect(credentialOf({ type: "api", key: "user@example.com:secret1" })).toEqual({
      kind: "email",
      value: "user@example.com:secret1",
      email: "user@example.com",
      password: "secret1"
    })

    const chunked = credentialOf({
      type: "api",
      key: "arena-auth-prod-v1.1=SECOND; arena-auth-prod-v1.0=base64-FIRST"
    })
    expect(chunked.kind).toBe("cookie")
    expect(chunked.value).toBe("base64-FIRSTSECOND")

    const fromJson = credentialOf({
      type: "api",
      key: JSON.stringify([
        { name: "arena-auth-prod-v1.0", value: "base64-A" },
        { name: "arena-auth-prod-v1.1", value: "B" }
      ])
    })
    expect(fromJson.value).toBe("base64-AB")

    expect(credentialOf({ type: "api", key: "base64-xyz" }).value).toBe("base64-xyz")
    expect(credentialOf({ type: "api", key: "" })).toBeNull()
  })

  test("email sign-in stores the session and the chat uses the site protocol", async () => {
    const captures = []
    const restore = installArenaStub({ captures })

    try {
      const hooks = await ArenaAuthPlugin({}, {
        apiBase: BASE,
        allowMissingRecaptcha: true
      })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "user@example.com:secret1"
      }))
      // Let the background warm-up (sign-in + catalogue) settle.
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-haiku-5.5-high",
          messages: [
            { role: "system", content: "Be terse" },
            { role: "user", content: "first question" }
          ]
        })
      })

      expect(res.status).toBe(200)

      const signIn = captures.find((c) => c.path.endsWith("/nextjs-api/sign-in/email"))
      expect(signIn).toBeDefined()
      expect(JSON.parse(signIn.body)).toEqual({
        email: "user@example.com",
        password: "secret1",
        shouldLinkHistory: true
      })

      const chat = captures.find((c) => c.path.endsWith("/nextjs-api/stream/create-evaluation"))
      expect(chat).toBeDefined()
      expect(chat.headers.get("content-type")).toBe("text/plain;charset=UTF-8")
      expect(chat.headers.get("origin")).toBe(BASE)
      expect(chat.headers.get("referer")).toBe(`${BASE}/?mode=direct`)
      const cookieHeader = chat.headers.get("cookie")
      // The captured chunks were joined; the short session travels as one
      // unsplit cookie pair.
      expect(cookieHeader).toContain(`arena-auth-prod-v1=CHUNK_A_partCHUNK_B_part`)
      expect(cookieHeader).toContain("provisional_user_id=prov-1")

      const payload = JSON.parse(chat.body)
      expect(payload.mode).toBe("direct-battle")
      expect(payload.modelAId).toBe(UUID)
      expect(payload.modality).toBe("text")
      expect(payload.userMessageId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      )
      expect(payload.userMessage.content).toContain("Be terse")
      expect(payload.userMessage.content).toContain("first question")

      const joined = await readAll(res)
      expect(joined).toContain("Hello from Arena")
      expect(joined).toContain("thinking quietly")
      expect(joined).toContain('"finish_reason":"stop"')
      expect(joined).toContain("[DONE]")
    } finally {
      restore()
    }
  })

  test("missing reCAPTCHA token fails with actionable guidance", async () => {
    const captures = []
    const restore = installArenaStub({ captures })

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-some-valid-looking-cookie-value"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: UUID,
          messages: [{ role: "user", content: "hi" }]
        })
      })

      expect(res.status).toBe(428)
      const data = await res.json()
      expect(data.error.message).toContain("reCAPTCHA")
      expect(data.error.message).toContain("arena-chat-readiness")

      // No chat request left the process.
      expect(captures.some((c) => c.path.includes("create-evaluation"))).toBe(false)
    } finally {
      restore()
    }
  })

  test("challenge action consumes one manual token and does not replay a denied POST", async () => {
    const captures = []
    const restore = installArenaStub({
      captures,
      evaluation: () => new Response("verification required", { status: 403 })
    })
    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, vault: false })
      const getAuth = async () => ({ type: "api", key: "base64-cookie-for-action-test" })
      const loaded = await hooks.auth.loader(getAuth)
      const request = () => loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: UUID, messages: [{ role: "user", content: "hi" }] })
      })
      expect((await hooks.auth.action("set-recaptcha-token", getAuth)).ok).toBe(false)
      const check = () => hooks.auth.action("arena-chat-readiness", getAuth)
      expect(await check()).toMatchObject({ ok: false, catalogue: "live", verification: "browser-verification-required" })
      expect((await request()).status).toBe(428)
      const accepted = await hooks.auth.action("set-recaptcha-token", getAuth, { token: "captcha_test_token_123456" })
      expect(accepted.ok).toBe(true)
      expect(JSON.stringify(accepted)).not.toContain("captcha_test_token_")
      const ready = await check()
      expect(ready).toMatchObject({ ok: true, catalogue: "live", verification: "one-attempt-available" })
      expect(JSON.stringify(ready)).not.toContain("captcha_test_token_")
      expect(captures.filter((record) => record.path.includes("create-evaluation"))).toHaveLength(0)
      expect((await request()).status).toBe(403)
      expect((await check()).verification).toBe("browser-verification-required")
      expect((await request()).status).toBe(428)
      const posts = captures.filter((record) => record.path.includes("create-evaluation"))
      expect(posts).toHaveLength(1)
      expect(JSON.parse(posts[0].body).recaptchaV3Token).toBe("captcha_test_token_123456")
    } finally {
      restore()
    }
  })

  test("recaptchaToken option rides the payload, never a header", async () => {
    const captures = []
    const restore = installArenaStub({ captures })

    try {
      const hooks = await ArenaAuthPlugin({}, {
        apiBase: BASE,
        recaptchaToken: "recaptcha_tok_123",
        allowMissingRecaptcha: false
      })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-cookie-value-for-option-test"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: UUID,
          messages: [{ role: "user", content: "hi" }]
        })
      })

      expect(res.status).toBe(200)
      const chat = captures.find((c) => c.path.endsWith("/nextjs-api/stream/create-evaluation"))
      const payload = JSON.parse(chat.body)
      expect(payload.recaptchaV3Token).toBe("recaptcha_tok_123")
      expect(chat.headers.get("x-recaptcha-token")).toBeNull()
    } finally {
      restore()
    }
  })

  test("follow-up turns reuse the conversation and send only the tail", async () => {
    const captures = []
    const restore = installArenaStub({ captures })

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-cookie-value-for-followup-test"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const call = (body) =>
        loaded.fetch(`${BASE}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        })

      await call({
        model: UUID,
        messages: [{ role: "user", content: "first" }]
      })
      await call({
        model: UUID,
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "Hello from Arena" },
          { role: "user", content: "second" }
        ]
      })

      const created = captures.filter((c) => c.path.endsWith("/nextjs-api/stream/create-evaluation"))
      const followUps = captures.filter((c) => c.path.includes("/nextjs-api/stream/post-to-evaluation/"))
      expect(created).toHaveLength(1)
      expect(followUps).toHaveLength(1)

      const firstPayload = JSON.parse(created[0].body)
      expect(followUps[0].path).toContain(firstPayload.id)
      const followUpPayload = JSON.parse(followUps[0].body)
      expect(followUpPayload.mode).toBeUndefined()
      expect(followUpPayload.userMessage.content).toBe("second")
    } finally {
      restore()
    }
  })

  test("a UUID model id passes through without a catalogue", async () => {
    const captures = []
    const restore = installArenaStub({ captures, catalogue: { models: [] } })

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-cookie-value-for-uuid-test"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: UUID,
          messages: [{ role: "user", content: "hi" }]
        })
      })

      expect(res.status).toBe(200)
      const chat = captures.find((c) => c.path.endsWith("/nextjs-api/stream/create-evaluation"))
      expect(JSON.parse(chat.body).modelAId).toBe(UUID)
    } finally {
      restore()
    }
  })

  test("arena-direct resolves through the live catalogue", async () => {
    const captures = []
    const restore = installArenaStub({ captures })

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-cookie-value-for-placeholder-test"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "arena-direct",
          messages: [{ role: "user", content: "hi" }]
        })
      })

      expect(res.status).toBe(200)
      const chat = captures.find((c) => c.path.endsWith("/nextjs-api/stream/create-evaluation"))
      expect(JSON.parse(chat.body).modelAId).toBe(UUID)
    } finally {
      restore()
    }
  })

  test("an unknown non-UUID model fails with catalogue guidance", async () => {
    const restore = installArenaStub({})

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-cookie-value-for-unknown-test"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "not-a-real-model",
          messages: [{ role: "user", content: "hi" }]
        })
      })

      expect(res.status).toBe(502)
      const data = await res.json()
      expect(data.error.message).toContain("not in the account's catalogue")
      expect(data.error.message).toContain("arena-direct")
    } finally {
      restore()
    }
  })

  test("a Cloudflare challenge during email sign-in explains the way out", async () => {
    const restore = installArenaStub({
      signIn: () => new Response("<html>Just a moment…</html>", {
        status: 403,
        headers: { "content-type": "text/html" }
      })
    })

    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "user@example.com:secret1"
      }))
      await new Promise((r) => setTimeout(r, 20))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: UUID,
          messages: [{ role: "user", content: "hi" }]
        })
      })

      expect(res.status).toBe(502)
      const data = await res.json()
      expect(data.error.message).toContain("Cloudflare")
      expect(data.error.message).toContain("paste the")
    } finally {
      restore()
    }
  })

  test("cross-origin magpie requests are refused, never proxied", async () => {
    const hooks = await ArenaAuthPlugin({}, { apiBase: BASE })
    const loaded = await hooks.auth.loader(async () => ({
      type: "api",
      key: "base64-cookie-value-for-origin-test"
    }))

    const res = await loaded.fetch("https://evil.example/chat/completions", {
      method: "POST",
      body: "{}"
    })
    expect(res.status).toBe(403)
    const data = await res.json()
    expect(data.error.message).toContain("unexpected origin")
  })

  test("usage and check-in stay honest on the bridge lane", async () => {
    const hooks = await ArenaAuthPlugin({}, {})
    const usage = await hooks.auth.usage(async () => ({
      type: "api",
      key: "base64-cookie-value-for-usage-test"
    }))
    expect(usage.plan).toBe("Arena")
    expect(usage.windows).toEqual([])

    const checkin = await hooks.auth.checkin(async () => ({
      type: "api",
      key: "base64-cookie-value-for-checkin-test"
    }))
    expect(checkin.ok).toBe(false)
    expect(checkin.message).toContain("No check-in")
  })

  test("unknown action is named", async () => {
    const hooks = await ArenaAuthPlugin({}, {})
    const result = await hooks.auth.action("fly-to-mars", async () => null)
    expect(result.ok).toBe(false)
    expect(result.message).toContain("fly-to-mars")
  })

  test("single-account guard stays active on the bridge lane", async () => {
    // The guard is declared on the adapter; the loader warns through the
    // logger when a second account appears.
    expect(_internal.arenaAdapter.allowMultiAccount).toBe(false)
    expect(_internal.arenaAdapter.notice).toContain("never send private code")
  })
})

describe("arena prompt folding", () => {
  test("system + older turns fold into one prompt, newest user last", () => {
    const prompt = foldPrompt({
      // folded via array below
    })
    expect(prompt).toBe("")

    const folded = foldPrompt(
      [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "hello" },
        { role: "assistant", content: "Hi!" },
        { role: "user", content: "continue" }
      ],
      { budget: 10_000 }
    )
    expect(folded).toContain("You are helpful.")
    expect(folded).toContain("Earlier conversation:")
    expect(folded).toContain("User: hello")
    expect(folded).toContain("Assistant: Hi!")
    expect(folded.trim().endsWith("continue")).toBe(true)
  })

  test("the budget cuts the oldest transcript lines first", () => {
    const folded = foldPrompt(
      [
        { role: "user", content: "A".repeat(500) },
        { role: "assistant", content: "B".repeat(500) },
        { role: "user", content: "C".repeat(500) },
        { role: "assistant", content: "D".repeat(500) },
        { role: "user", content: "final" }
      ],
      { budget: 1200 }
    )
    expect(folded).not.toContain("A".repeat(500))
    expect(folded).toContain("final")
    expect(folded.length).toBeLessThan(2400)
  })
})


test("Arena's browser action hands off only to the official page and never claims to verify Magpie", async () => {
  const opened = []
  const started = await openArenaVerificationBrowser(async (url) => { opened.push(url) })
  expect(opened).toEqual(["https://arena.ai/"])
  expect(started.message).toContain("does not verify Magpie")
  const unavailable = await openArenaVerificationBrowser(async () => { throw new Error("fixture") })
  expect(unavailable).toMatchObject({ ok: false, url: "https://arena.ai/" })
})

test("legacy Arena explicitly rejects loading a second web account into one instance", async () => {
  const restore = installArenaStub({})
  try {
    const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, vault: false })
    await hooks.auth.loader(async () => ({ type: "api", key: "base64-first-account-fixture" }))
    await expect(hooks.auth.loader(async () => ({ type: "api", key: "base64-other-account-fixture" })))
      .rejects.toThrow("supports one account per plugin instance")
    await hooks.provider.models({}, { auth: { type: "api", key: "base64-first-account-fixture" } })
  } finally {
    restore()
  }
})
