// test/protocol.test.mjs
//
// PROTOCOL-INFINALL.md and PROTOCOL-ARENA.md make claims about wire shapes.
// Documentation drifts from code silently; a protocol document that describes
// a parser which no longer exists is worse than no document, because it sends
// the next reader looking in the wrong place.
//
// These tests read the documents and check the shapes they promise are the
// shapes the code actually accepts.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

import { parseInfinallEvent, parseArenaLine } from "../src/core/sse.mjs"

const infinallDoc = readFileSync(new URL("../PROTOCOL-INFINALL.md", import.meta.url), "utf8")
const arenaDoc = readFileSync(new URL("../PROTOCOL-ARENA.md", import.meta.url), "utf8")

describe("protocol doc: Infinall agrees with the parser", () => {
  test("every delta shape the doc promises is accepted", () => {
    // The table in §4 lists the payload forms.
    expect(parseInfinallEvent('"text"').kind).toBe("text")
    expect(parseInfinallEvent('{"type":"text","text":"t"}').kind).toBe("text")
    expect(parseInfinallEvent('{"type":"delta","text":"t"}').kind).toBe("text")
    expect(parseInfinallEvent('{"type":"chunk","text":"t"}').kind).toBe("text")
    expect(parseInfinallEvent('{"type":"token","text":"t"}').kind).toBe("text")
    expect(parseInfinallEvent('{"type":"content","content":"t"}').kind).toBe("text")
  })

  test("the control events the doc lists exist", () => {
    expect(parseInfinallEvent('{"type":"model","model":"m"}').kind).toBe("model")
    expect(parseInfinallEvent('{"type":"context","used":1}').kind).toBe("context")
    expect(parseInfinallEvent('{"type":"error","message":"e"}').kind).toBe("error")
    expect(parseInfinallEvent('{"type":"done"}').kind).toBe("done")
    expect(parseInfinallEvent("[DONE]").kind).toBe("done")
  })

  test("the context row says it feeds usage, which it now does", () => {
    expect(infinallDoc).toContain("reported by `auth.usage`")
    expect(infinallDoc).not.toContain("forwarded to the events consumer")
  })

  test("the doc names no delta shape the parser cannot produce", () => {
    // Take the documented object forms literally: each must parse to a known
    // kind, never to "ignore". Exact JSON rather than scraping the table,
    // because a table row can describe several forms at once.
    const documented = [
      '{"type":"text","text":"t"}',
      '{"type":"delta","text":"t"}',
      '{"type":"chunk","text":"t"}',
      '{"type":"token","text":"t"}',
      '{"type":"content","content":"t"}',
      '{"type":"model","model":"m"}',
      '{"type":"context","used":1}',
      '{"type":"error","message":"e"}',
      '{"type":"done"}'
    ]
    for (const payload of documented) {
      const kind = parseInfinallEvent(payload).kind
      expect({ payload, ignored: kind === "ignore" }).toEqual({ payload, ignored: false })
      // And the doc names the type it relies on. Combined rows such as
      // `"delta"｜"chunk"` count: the name appears in the table either way.
      const type = JSON.parse(payload).type
      expect({ payload, documented: infinallDoc.includes(`"${type}"`) }).toEqual({
        payload,
        documented: true
      })
    }
  })

  test("the documented endpoints appear in the code", () => {
    const src = readFileSync(new URL("../src/adapters/infinall.mjs", import.meta.url), "utf8")
    for (const path of ["/auth/refresh", "/chat/api/chat", "/chat/api/runs/"]) {
      expect({ path, found: src.includes(path) }).toEqual({ path, found: true })
      expect({ path, documented: infinallDoc.includes(path) }).toEqual({ path, documented: true })
    }
  })

  test("every multipart field the doc lists is sent", () => {
    const src = readFileSync(new URL("../src/adapters/infinall.mjs", import.meta.url), "utf8")
    const fields = ["message", "conversation_id", "model", "history", "doc_ids", "user_seq", "brand_id", "web_search", "title", "time_zone"]
    for (const field of fields) {
      expect({ field, sent: src.includes(`form.append("${field}"`) }).toEqual({ field, sent: true })
      expect({ field, doc: infinallDoc.includes(`\`${field}\``) }).toEqual({ field, doc: true })
    }
  })
})

describe("protocol doc: Arena agrees with the parser", () => {
  test("every stream prefix the doc lists is accepted", () => {
    expect(parseArenaLine('a0:"t"').kind).toBe("text")
    expect(parseArenaLine('ag:"t"').kind).toBe("reasoning")
    expect(parseArenaLine('a3:{"message":"e"}').kind).toBe("error")
    expect(parseArenaLine('ad:{"finishReason":"stop"}').kind).toBe("finish")
  })

  test("the SSE wrapper and OpenAI-style chunk are accepted, as documented", () => {
    expect(parseArenaLine('data: a0:"wrapped"').kind).toBe("text")
    const openai = parseArenaLine('{"choices":[{"delta":{"content":"oa"}}]}')
    expect(Array.isArray(openai) ? openai[0].kind : openai.kind).toBe("text")
  })

  test("the documented paths appear in the code", () => {
    const src = readFileSync(new URL("../src/adapters/arena.mjs", import.meta.url), "utf8")
    for (const path of ["/nextjs-api/model-catalog", "/nextjs-api/sign-in/email", "/stream/create-evaluation", "/stream/post-to-evaluation/", "/token?grant_type=refresh_token"]) {
      expect({ path, found: src.includes(path) }).toEqual({ path, found: true })
      // The refresh URL is assembled from a discovered host, so the doc
      // describes it by shape rather than by literal.
      if (!path.startsWith("/token")) {
        expect({ path, documented: arenaDoc.includes(path) }).toEqual({ path, documented: true })
      }
    }
  })

  test("the payload fields the doc lists are sent", () => {
    const src = readFileSync(new URL("../src/adapters/arena.mjs", import.meta.url), "utf8")
    for (const field of ["modelAId", "userMessageId", "modelAMessageId", "recaptchaV3Token", "modality", "experimental_attachments"]) {
      expect({ field, sent: src.includes(field) }).toEqual({ field, sent: true })
      expect({ field, doc: arenaDoc.includes(field) }).toEqual({ field, doc: true })
    }
  })
})

describe("protocol doc: the honesty claims hold", () => {
  test("the docs say attachments are unsupported, and the code agrees", async () => {
    const { infinallAdapter } = await import("../src/adapters/infinall.mjs")
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    expect(infinallDoc).toContain("Not supported")
    expect(arenaDoc).toContain("Not supported")
    expect(infinallAdapter.modelDefaults.attachment).toBe(false)
    expect(arenaAdapter.modelDefaults.attachment).toBe(false)
  })

  test("the docs say Arena has no tool channel, and the code agrees", async () => {
    const { arenaAdapter } = await import("../src/adapters/arena.mjs")
    expect(arenaDoc).toContain("Not supported")
    expect(arenaAdapter.modelDefaults.tool_call).toBe(false)
  })

  test("each doc states when it was verified", () => {
    expect(infinallDoc).toMatch(/Last verified \| \d{4}-\d{2}-\d{2}/)
    expect(arenaDoc).toMatch(/Last verified \| \d{4}-\d{2}-\d{2}/)
  })
})
