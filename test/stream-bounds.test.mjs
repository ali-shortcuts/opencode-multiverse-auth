// test/stream-bounds.test.mjs
//
// Stream parsers read untrusted network input, so they are bounded and
// their output must not depend on how the bytes happened to be chunked.
// The chunk-boundary tests split a valid (and an invalid) stream at every
// possible byte offset and require identical output; the bounds tests prove
// a runaway line, a runaway buffer, a stalled stream and an abort all fail
// closed instead of growing or hanging.

import { describe, expect, test } from "bun:test"
import { sseLines, parseArenaLine, parseInfinallEvent, STREAM_LIMITS } from "../src/core/sse.mjs"

const encoder = new TextEncoder()

function streamOf(chunks) {
  let i = 0
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++])
      else controller.close()
    }
  })
}

async function collect(body, opts) {
  const lines = []
  for await (const line of sseLines(body, opts)) lines.push(line)
  return lines
}

// A realistic mixed stream: JSON text, a reasoning frame, a multi-byte
// UTF-8 character (é is two bytes, 😀 is four), a CRLF line, and a final
// line with no trailing newline.
const SAMPLE =
  'data: "Hello"\n' +
  'a0:"wörld 😀"\n' +
  'ag:"thinking…"\r\n' +
  'ad:{"finishReason":"stop"}\n' +
  'data: [DONE]'

describe("stream bounds: chunk boundaries do not change the output", () => {
  test("every two-way split of a valid stream yields the same lines", async () => {
    const bytes = encoder.encode(SAMPLE)
    const expected = await collect(streamOf([bytes]))
    expect(expected).toEqual([
      'data: "Hello"',
      'a0:"wörld 😀"',
      'ag:"thinking…"',
      'ad:{"finishReason":"stop"}',
      "data: [DONE]"
    ])
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const got = await collect(streamOf([bytes.slice(0, cut), bytes.slice(cut)]))
      expect(got).toEqual(expected)
    }
  })

  test("every two-way split of an invalid stream yields the same lines", async () => {
    const bad = 'data: {"type":"error","message":"boom"}\nnot-json\n{"broken":\n'
    const bytes = encoder.encode(bad)
    const expected = await collect(streamOf([bytes]))
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const got = await collect(streamOf([bytes.slice(0, cut), bytes.slice(cut)]))
      expect(got).toEqual(expected)
    }
    // And the parsers treat the pieces as they should.
    expect(parseInfinallEvent(expected[0].replace(/^data:\s?/, "")).kind).toBe("error")
    expect(parseInfinallEvent(expected[1]).kind).toBe("ignore")
    expect(parseInfinallEvent(expected[2]).kind).toBe("ignore")
  })

  test("a three-way split through a multi-byte character still decodes", async () => {
    const bytes = encoder.encode('a0:"😀"\n')
    // Cut inside the 4-byte emoji (bytes 4..7 are the emoji).
    const got = await collect(
      streamOf([bytes.slice(0, 5), bytes.slice(5, 7), bytes.slice(7)])
    )
    expect(got).toEqual(['a0:"😀"'])
  })

  test("a stream ending without [DONE] still yields its lines and ends", async () => {
    const lines = await collect(streamOf([encoder.encode('a0:"hi"\n')]))
    expect(lines).toEqual(['a0:"hi"'])
  })

  test("malformed UTF-8 is replaced, not fatal", async () => {
    const bad = new Uint8Array([0x61, 0x30, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x0a])
    const lines = await collect(streamOf([bad]))
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain("�")
    // The decoder replaces each bad byte with U+FFFD, so the line is a
    // valid JSON string carrying the replacement characters — it parses as
    // text rather than crashing the turn.
    expect(parseArenaLine(lines[0])).toEqual({ kind: "text", text: "��" })
  })
})

describe("stream bounds: limits fail closed", () => {
  test("a line longer than the limit throws", async () => {
    const long = encoder.encode("x".repeat(STREAM_LIMITS.maxLineBytes + 1) + "\n")
    await expect(collect(streamOf([long]))).rejects.toThrow("Stream line exceeded")
  })

  test("a buffer that never sees a newline throws at the buffer limit", async () => {
    const big = encoder.encode("y".repeat(STREAM_LIMITS.maxBufferBytes + 1))
    await expect(collect(streamOf([big]))).rejects.toThrow("Stream buffer exceeded")
  })

  test("a line just under the limit passes", async () => {
    const line = encoder.encode("z".repeat(STREAM_LIMITS.maxLineBytes - 1) + "\n")
    const lines = await collect(streamOf([line]))
    expect(lines.length).toBe(1)
  })

  test("a stalled stream hits the idle timeout", async () => {
    const stalled = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('a0:"first"\n'))
        // Never enqueue again, never close: the idle timer must fire.
      }
    })
    await expect(
      collect(stalled, { idleTimeoutMs: 50 })
    ).rejects.toThrow("Stream idle timeout after 50 ms")
  })

  test("an abort stops the read with the abort reason", async () => {
    const controller = new AbortController()
    const never = new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode('a0:"first"\n'))
      }
    })
    const promise = collect(never, { signal: controller.signal, idleTimeoutMs: 0 })
    controller.abort(new DOMException("user cancelled", "AbortError"))
    await expect(promise).rejects.toThrow("user cancelled")
  })

  test("an already-aborted signal throws before reading", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      collect(streamOf([encoder.encode("x\n")]), { signal: controller.signal })
    ).rejects.toThrow()
  })
})

describe("stream bounds: parser payload caps", () => {
  test("citations are capped", () => {
    const many = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ url: `https://x/${i}` })))
    const event = parseArenaLine(`ac:${many}`)
    expect(event.kind).toBe("citations")
    expect(event.citations.length).toBe(STREAM_LIMITS.maxCitations)
  })

  test("an oversized media payload is ignored, not buffered", () => {
    const big = JSON.stringify({ url: "https://x/y", pad: "p".repeat(STREAM_LIMITS.maxMediaBytes) })
    expect(parseArenaLine(`a2:${big}`).kind).toBe("ignore")
  })

  test("a normal media payload still parses", () => {
    const event = parseArenaLine('a2:{"url":"https://x/y.png"}')
    expect(event.kind).toBe("media")
  })
})
