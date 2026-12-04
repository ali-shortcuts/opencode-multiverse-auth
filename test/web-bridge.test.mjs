import { describe, expect, test } from "bun:test"
import { _internal } from "../index.mjs"

const {
  normaliseInfinallRefresh,
  normaliseArenaAuthInput,
  decodeArenaSession,
  encodeArenaSession,
  arenaSessionExpiresAt,
  isArenaSessionUsable,
  arenaCookiePairs,
  buildArenaCookieHeader,
  supabaseAuthBase,
  arenaRefreshTokenOf,
  looksLikeEmailCredentials,
  jwtExp,
  parseInfinallEvent,
  parseArenaLine,
  sseLines,
  renderToolPrompt,
  parseToolCalls,
  toolCallPayload,
  uuid7,
  randomId
} = _internal

describe("session: infinall credential formats", () => {
  test("bare token", () => {
    expect(normaliseInfinallRefresh("rt_bare_value_1")).toBe("rt_bare_value_1")
  })

  test("cookie header", () => {
    expect(normaliseInfinallRefresh("other=1; refresh_token=rt_two; x=y")).toBe("rt_two")
    expect(normaliseInfinallRefresh("refreshToken=rt_three")).toBe("rt_three")
  })

  test("credential.json shapes", () => {
    expect(normaliseInfinallRefresh('{"cookies":{"refresh_token":"rt_four"}}')).toBe("rt_four")
    expect(normaliseInfinallRefresh('{"refresh_token":"rt_five"}')).toBe("rt_five")
    expect(
      normaliseInfinallRefresh('[{"name":"refresh_token","value":"rt_six"}]')
    ).toBe("rt_six")
  })

  test("unparseable input yields empty", () => {
    expect(normaliseInfinallRefresh("a=b;c=d;e=f")).toBe("")
    expect(normaliseInfinallRefresh("")).toBe("")
    expect(normaliseInfinallRefresh('{"nope":true}')).toBe("")
  })
})

const SESSION = {
  access_token: "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE5OTk5OTk5OTksImlzcyI6Imh0dHBzOi8vbG1hcmVuYS5zdXBhYmFzZS5jby9hdXRoL3YxIn0.sig",
  refresh_token: "supa-refresh-1",
  expires_at: 9999999999
}

describe("session: arena auth cookie", () => {
  const encoded = encodeArenaSession(SESSION)

  test("encode/decode roundtrip", () => {
    expect(encoded.startsWith("base64-")).toBe(true)
    const decoded = decodeArenaSession(encoded)
    expect(decoded.refresh_token).toBe("supa-refresh-1")
    expect(decoded.expires_at).toBe(9999999999)
    expect(decodeArenaSession("not-a-session")).toBeNull()
    expect(decodeArenaSession("base64-!!!!")).toBeNull()
  })

  test("expiry checks", () => {
    expect(arenaSessionExpiresAt(encoded)).toBe(9999999999000)
    expect(isArenaSessionUsable(encoded, 60)).toBe(true)

    const stale = encodeArenaSession({ ...SESSION, expires_at: 1000 })
    expect(isArenaSessionUsable(stale, 0)).toBe(false)
  })

  test("normalise accepts chunked cookie headers in any order", () => {
    const joined = normaliseArenaAuthInput(
      `arena-auth-prod-v1.1=TAIL; other=x; arena-auth-prod-v1.0=base64-HEAD`
    )
    expect(joined).toBe("base64-HEADTAIL")
  })

  test("normalise accepts cookie-export JSON arrays", () => {
    const joined = normaliseArenaAuthInput(
      JSON.stringify([
        { name: "arena-auth-prod-v1.0", value: "base64-A" },
        { name: "arena-auth-prod-v1.2", value: "C" },
        { name: "arena-auth-prod-v1.1", value: "B" }
      ])
    )
    expect(joined).toBe("base64-ABC")
  })

  test("normalise accepts whitespace-separated chunks", () => {
    const joined = normaliseArenaAuthInput("base64-AAA BBB")
    expect(joined).toBe("base64-AAABBB")
  })

  test("long sessions re-split at 3180 bytes and rejoin losslessly", () => {
    const long = encoded.repeat(100) // well past one chunk
    const pairs = arenaCookiePairs(long)
    expect(pairs.length).toBeGreaterThan(1)
    for (const [name, value] of pairs) {
      expect(name.startsWith("arena-auth-prod-v1.")).toBe(true)
      expect(value.length).toBeLessThanOrEqual(3180)
    }
    expect(pairs.map(([, v]) => v).join("")).toBe(long)
  })

  test("cookie header builder orders cf cookies first", () => {
    const header = buildArenaCookieHeader({
      arenaAuth: "base64-sess",
      cfClearance: "cf1",
      cfBm: "bm1",
      cfuvid: "uv1",
      provisionalUserId: "prov1"
    })
    expect(header).toBe(
      "cf_clearance=cf1; __cf_bm=bm1; _cfuvid=uv1; provisional_user_id=prov1; arena-auth-prod-v1=base64-sess"
    )
  })

  test("supabase base comes from the iss claim", () => {
    expect(supabaseAuthBase(encoded)).toBe("https://lmarena.supabase.co/auth/v1")
    expect(supabaseAuthBase("")).toBe("")
  })

  test("refresh token is reachable from the session", () => {
    expect(arenaRefreshTokenOf(encoded)).toBe("supa-refresh-1")
  })

  test("email:password paste detection", () => {
    expect(looksLikeEmailCredentials("user@example.com:pw")).toEqual({
      email: "user@example.com",
      password: "pw"
    })
    expect(looksLikeEmailCredentials("no colon here")).toBeNull()
    expect(looksLikeEmailCredentials("base64-abc:def")).toBeNull()
    expect(looksLikeEmailCredentials("has space:pw")).toBeNull()
  })
})

describe("session: jwt helpers", () => {
  test("jwtExp reads the exp claim", () => {
    const token =
      "eyJhbGciOiJIUzI1NiJ9." +
      btoa(JSON.stringify({ exp: 1750000000 }))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "") +
      ".sig"
    expect(jwtExp(token)).toBe(1750000000)
    expect(jwtExp("garbage")).toBe(0)
  })
})

describe("sse: infinall dialect", () => {
  test("text strings become content", () => {
    expect(parseInfinallEvent('"hello "')).toEqual({ kind: "text", text: "hello " })
  })

  test("model, context, error and done frames", () => {
    expect(parseInfinallEvent('{"type":"model","model":"m1"}')).toEqual({
      kind: "model", model: "m1"
    })
    expect(parseInfinallEvent('{"type":"context","used":42}')).toEqual({
      kind: "context", context: 42
    })
    expect(parseInfinallEvent('{"type":"error","message":"boom"}').kind).toBe("error")
    expect(parseInfinallEvent("[DONE]").kind).toBe("done")
    expect(parseInfinallEvent("nonsense").kind).toBe("ignore")
  })
})

describe("sse: arena dialect", () => {
  test("a0/ag deltas", () => {
    expect(parseArenaLine('a0:"Hi"')).toEqual({ kind: "text", text: "Hi" })
    expect(parseArenaLine('ag:"thinking"')).toEqual({ kind: "reasoning", reasoning: "thinking" })
  })

  test("data: prefix is stripped", () => {
    expect(parseArenaLine('data: a0:"Hi"')).toEqual({ kind: "text", text: "Hi" })
  })

  test("finish and error frames", () => {
    expect(parseArenaLine('ad:{"finishReason":"stop"}')).toEqual({
      kind: "finish", finish: "stop"
    })
    expect(parseArenaLine('a3:"rate limited"').kind).toBe("error")
    expect(parseArenaLine("a3:{\"message\":\"bad\"}").message).toBe("bad")
  })

  test("media and citations pass through", () => {
    expect(parseArenaLine('a2:[{"url":"https://x/img.png"}]').kind).toBe("media")
    expect(parseArenaLine('ak:{"data":"abc","mimeType":"image/png"}').kind).toBe("media")
    expect(parseArenaLine("ac:[1]").kind).toBe("citations")
  })

  test("OpenAI-style JSON chunks are accepted", () => {
    const events = parseArenaLine(
      '{"choices":[{"delta":{"reasoning_content":"r","content":"c"}}]}'
    )
    expect(events).toEqual([
      { kind: "reasoning", reasoning: "r" },
      { kind: "text", text: "c" }
    ])
  })
})

describe("sse: line scanner", () => {
  test("splits CRLF frames and keeps the unterminated tail", async () => {
    const enc = new TextEncoder()
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('data: "a"\r\ndata: "b"\n'))
        c.enqueue(enc.encode('data: "c"'))
        c.close()
      }
    })
    const lines = []
    for await (const line of sseLines(body)) lines.push(line)
    expect(lines).toEqual(['data: "a"', 'data: "b"', 'data: "c"'])
  })
})

describe("tools: text convention", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Reads weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"]
        }
      }
    }
  ]

  test("render lists every tool with its signature", () => {
    const prompt = renderToolPrompt(tools)
    expect(prompt).toContain("get_weather")
    expect(prompt).toContain("Reads weather")
    expect(prompt).toContain("city: string")
    expect(prompt).toContain("need_tool")
    expect(renderToolPrompt([], "auto")).toBe("")
    expect(renderToolPrompt(tools, "none")).toBe("")
  })

  test("parse extracts a valid call and drops unknown names", () => {
    const text =
      'Let me check.\n```json\n{"status":"need_tool","calls":[{"name":"get_weather","arguments":{"city":"Tehran"}},{"name":"hack","arguments":{}}]}\n```'
    const { calls, preamble } = parseToolCalls(text, tools)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe("get_weather")
    expect(calls[0].arguments).toEqual({ city: "Tehran" })
    expect(preamble).toBe("Let me check.")
  })

  test("a bare need_tool object without a fence is accepted", () => {
    const { calls } = parseToolCalls(
      '{"status":"need_tool","calls":[{"name":"get_weather","arguments":{"city":"Oslo"}}]}',
      tools
    )
    expect(calls).toHaveLength(1)
  })

  test("toolCallPayload produces OpenAI tool_calls", () => {
    const payload = toolCallPayload([{ name: "get_weather", arguments: { city: "Tehran" } }])
    expect(payload[0].type).toBe("function")
    expect(payload[0].function.name).toBe("get_weather")
    expect(JSON.parse(payload[0].function.arguments)).toEqual({ city: "Tehran" })
    expect(payload[0].id.startsWith("call_")).toBe(true)
  })
})

describe("uuid7", () => {
  test("produces version-7 UUIDs", () => {
    const id = uuid7()
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })

  test("timestamps never move backwards in one process", () => {
    const base = 1_700_000_000_000
    const ids = [uuid7(base), uuid7(base), uuid7(base - 5)]
    const stamps = ids.map((id) =>
      BigInt(id.replace(/-/g, "").slice(0, 12).replace(/^/, "0x"), 16)
    )
    // All three parse; the generator must have advanced monotonically.
    expect(stamps[1] >= stamps[0]).toBe(true)
    expect(stamps[2] >= stamps[1]).toBe(true)
    expect(randomId()).not.toBe(randomId())
  })
})
