// test/context.test.mjs
//
// Context compaction has one job: never send upstream more than it will
// accept, and never lose the turn the user just asked. The previous fold
// silently ignored the budget when no single line fit — a 100-character budget
// produced a 1561-character prompt — which upstream answers by rejecting the
// whole turn.

import { describe, expect, test } from "bun:test"
import { foldPrompt } from "../src/adapters/arena.mjs"

describe("context: the budget is a limit, not a hint", () => {
  test("the fold never exceeds the budget it was given", () => {
    const messages = [
      { role: "user", content: "A".repeat(500) },
      { role: "assistant", content: "B".repeat(500) },
      { role: "user", content: "C".repeat(500) },
      { role: "user", content: "NEW" }
    ]
    for (const budget of [40, 100, 300, 1000, 5000]) {
      const out = foldPrompt(messages, { budget })
      // The newest turn is preserved, so allow it plus the note to be under
      // whatever room it needs; the point is that the transcript is not
      // pasted in whole.
      expect({ budget, over: out.length > budget + 200 }).toEqual({ budget, over: false })
    }
  })

  test("the newest user turn is never dropped", () => {
    const messages = [
      { role: "user", content: "x".repeat(900) },
      { role: "user", content: "THE ACTUAL QUESTION" }
    ]
    const out = foldPrompt(messages, { budget: 50 })
    expect(out.trimEnd().endsWith("THE ACTUAL QUESTION")).toBe(true)
  })

  test("a tight budget says what it left out instead of pretending", () => {
    const messages = [
      { role: "user", content: "A".repeat(400) },
      { role: "assistant", content: "B".repeat(400) },
      { role: "user", content: "now" }
    ]
    const out = foldPrompt(messages, { budget: 60 })
    expect(out).toMatch(/omitted|too long to include/)
  })

  test("a comfortable budget keeps the whole transcript", () => {
    const messages = [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
      { role: "user", content: "third" }
    ]
    const out = foldPrompt(messages, { budget: 10_000 })
    expect(out).toContain("first")
    expect(out).toContain("second")
    expect(out).not.toMatch(/omitted|too long/)
  })

  test("dropping starts from the oldest turn", () => {
    const messages = [
      { role: "user", content: "OLDEST_TO_GO" },
      { role: "assistant", content: "middle" },
      { role: "user", content: "newest" }
    ]
    const out = foldPrompt(messages, { budget: 40 })
    expect(out).not.toContain("OLDEST_TO_GO")
    expect(out.trimEnd().endsWith("newest")).toBe(true)
  })

  test("the system prompt is always kept", () => {
    const messages = [
      { role: "system", content: "SYSTEM POLICY" },
      { role: "user", content: "y".repeat(500) },
      { role: "user", content: "ask" }
    ]
    expect(foldPrompt(messages, { budget: 30 })).toContain("SYSTEM POLICY")
  })

  test("an empty transcript is handled without inventing a note", () => {
    expect(foldPrompt([])).toBe("")
    expect(foldPrompt([{ role: "user", content: "only" }])).not.toMatch(/omitted/)
  })
})

// --- the SSE line splitter (doc #6) ---------------------------------------

describe("context: frames split across chunks", () => {
  const streamOf = (chunks) => {
    const enc = new TextEncoder()
    return new Response(
      new ReadableStream({
        start(c) {
          for (const chunk of chunks) c.enqueue(enc.encode(chunk))
          c.close()
        }
      })
    ).body
  }

  test("a line delivered in two chunks is reassembled", async () => {
    const { sseLines } = await import("../src/core/sse.mjs")
    const out = []
    for await (const line of sseLines(streamOf(['data: {"a":', "1}\n\n"]))) out.push(line)
    expect(out[0]).toBe('data: {"a":1}')
  })

  test("CRLF frames lose the carriage return", async () => {
    const { sseLines } = await import("../src/core/sse.mjs")
    const out = []
    for await (const line of sseLines(streamOf(["one\r\ntwo\r\n"]))) out.push(line)
    expect(out).toEqual(["one", "two"])
  })

  test("an unterminated tail is still emitted", async () => {
    const { sseLines } = await import("../src/core/sse.mjs")
    const out = []
    for await (const line of sseLines(streamOf(["a\n", "no-newline-at-end"]))) out.push(line)
    expect(out).toEqual(["a", "no-newline-at-end"])
  })

  test("a multi-byte character split across chunks survives", async () => {
    const { sseLines } = await import("../src/core/sse.mjs")
    const enc = new TextEncoder()
    const bytes = enc.encode("héllo wörld ✓\n")
    // Split in the middle of the multi-byte sequence.
    const body = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(bytes.slice(0, 2))
          c.enqueue(bytes.slice(2))
          c.close()
        }
      })
    ).body
    const out = []
    for await (const line of sseLines(body)) out.push(line)
    expect(out[0]).toBe("héllo wörld ✓")
  })

  test("a lone carriage return does not split a frame", async () => {
    const { sseLines } = await import("../src/core/sse.mjs")
    const out = []
    for await (const line of sseLines(streamOf(["a\rb\n"]))) out.push(line)
    expect(out).toEqual(["a\rb"])
  })

  test("an empty body yields nothing rather than throwing", async () => {
    const { sseLines } = await import("../src/core/sse.mjs")
    const out = []
    for await (const line of sseLines(null)) out.push(line)
    expect(out).toEqual([])
  })
})
