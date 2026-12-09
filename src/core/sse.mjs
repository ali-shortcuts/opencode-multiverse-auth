// @ts-check
// src/core/sse.mjs — one line scanner, two site dialects.
//
// Both web-chat lanes answer with text/event-stream style bodies but with
// different payload dialects:
//
//   Infinall (runs/{id}/events):
//     data: "text chunk"                      JSON string = content delta
//     data: {"type":"model","model":…}        routed model id
//     data: {"type":"context","used":…}       prompt context size
//     data: {"type":"error","message":…}      run failed
//     data: [DONE]                            end of run
//
//   Arena (create-evaluation / post-to-evaluation, Vercel AI data stream):
//     a0:"text"          content delta
//     ag:"thinking"      reasoning delta
//     a2:[…] / ak:{…}    image / media output (markdown-able)
//     ac:[…]             citation sources
//     a3:…               upstream error
//     ad:{"finishReason":"stop"}
//     (lines may carry an `data: ` SSE prefix; OpenAI-style JSON chunks are
//     also accepted because some arena deployments proxy through one)

import { fingerprint } from "./cache.mjs"
import { safeErrorMessage } from "./errors.mjs"

// --- stream limits --------------------------------------------------------
//
// An upstream that never ends, or one line that never ends, must not grow
// memory without bound. The defaults are generous — a real turn is far
// smaller — and adapters may tighten them per lane. A limit breach fails
// the turn with a clear error instead of truncating silently.
export const STREAM_LIMITS = {
  maxBufferBytes: 1024 * 1024, // 1 MiB of unparsed buffered text
  maxLineBytes: 256 * 1024, // 256 KiB per line / event
  maxCitations: 64,
  maxMediaBytes: 256 * 1024,
  idleTimeoutMs: 120_000 // 2 min with no chunk at all
}

const textEncoder = new TextEncoder()
/** @param {string} text @returns {number} */
const byteLength = (text) => textEncoder.encode(text).length

/**
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {{ maxBufferBytes?: number, maxLineBytes?: number, idleTimeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {AsyncGenerator<string, void, unknown>}
 */
export async function* sseLines(
  body,
  {
    maxBufferBytes = STREAM_LIMITS.maxBufferBytes,
    maxLineBytes = STREAM_LIMITS.maxLineBytes,
    idleTimeoutMs = STREAM_LIMITS.idleTimeoutMs,
    signal
  } = {}
) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null
  let idleTimedOut = false
  let dead = false // set when the stream is abandoned: cancel it in finally
  const arm = () => {
    if (!idleTimeoutMs) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      idleTimedOut = true
      reader
        .cancel(new Error(`Stream idle timeout after ${idleTimeoutMs} ms`))
        .catch(() => {})
    }, idleTimeoutMs)
  }
  const disarm = () => {
    if (timer !== null) clearTimeout(timer)
  }
  const onAbort = () => {
    dead = true
    reader
      .cancel(signal?.reason || new DOMException("Aborted", "AbortError"))
      .catch(() => {})
  }
  if (signal?.aborted) {
    reader.releaseLock?.()
    throw signal.reason || new DOMException("Aborted", "AbortError")
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    arm()
    while (true) {
      let result
      try {
        result = await reader.read()
      } catch (error) {
        dead = true
        if (idleTimedOut) throw new Error(`Stream idle timeout after ${idleTimeoutMs} ms`)
        throw error
      }
      disarm()
      if (idleTimedOut) {
        dead = true
        throw new Error(`Stream idle timeout after ${idleTimeoutMs} ms`)
      }
      // reader.cancel() resolves a pending read as done instead of
      // rejecting it, so an abort that lands while a read is in flight
      // surfaces here, not as a clean end of stream. Without this check
      // the turn would deliver a truncated answer as if it had finished.
      if (signal?.aborted) {
        dead = true
        throw signal.reason || new DOMException("Aborted", "AbortError")
      }
      const { done, value } = result
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      if (byteLength(buffer) > maxBufferBytes) {
        dead = true
        throw new Error(`Stream buffer exceeded ${maxBufferBytes} bytes`)
      }
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "")
        buffer = buffer.slice(index + 1)
        if (byteLength(line) > maxLineBytes) {
          dead = true
          throw new Error(`Stream line exceeded ${maxLineBytes} bytes`)
        }
        yield line
      }
      arm()
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      if (byteLength(buffer) > maxLineBytes) {
        dead = true
        throw new Error(`Stream line exceeded ${maxLineBytes} bytes`)
      }
      yield buffer.replace(/\r$/, "")
    }
  } finally {
    disarm()
    signal?.removeEventListener("abort", onAbort)
    // Cancel only when the stream is abandoned (abort, timeout, bounds).
    // A normal early break releases the lock only: the Arena lane opens a
    // second reader on the same body after its verdict phase, and
    // cancelling here would kill the rest of the turn.
    if (dead) await reader.cancel().catch(() => {})
    reader.releaseLock?.()
  }
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// parseInfinallEvent(payload) -> { kind, text, model, context, message }
// kind: "text" | "model" | "context" | "error" | "done" | "ignore"
/**
 * @param {unknown} payload
 * @returns {import("./types.mjs").StreamEvent}
 */
export function parseInfinallEvent(payload) {
  const data = String(payload ?? "").trim()
  if (!data) return { kind: "ignore" }
  if (data === "[DONE]") return { kind: "done" }

  if (data.startsWith('"')) {
    const text = parseJson(data)
    if (typeof text === "string") return { kind: "text", text }
    return { kind: "ignore" }
  }

  if (!data.startsWith("{")) return { kind: "ignore" }
  const obj = /** @type {Record<string, unknown>} */ (parseJson(data) || {})
  if (!obj || typeof obj !== "object") return { kind: "ignore" }

  switch (obj.type) {
    case "model":
      return obj.model
        ? { kind: "model", model: String(obj.model) }
        : { kind: "ignore" }
    case "context":
      return { kind: "context", context: Number(obj.used) || 0 }
    case "error": {
      const message =
        (typeof obj.message === "string" && obj.message) ||
        (obj.error != null ? String(obj.error) : "") ||
        data
      return { kind: "error", message }
    }
    // The web client streams deltas as a bare JSON string ('"Hello"'), but
    // the site is not contractually bound to one shape. Reading only that form
    // meant a change on their side produced empty replies with no error.
    case "text":
    case "delta":
    case "chunk":
    case "token":
    case "content":
      if (typeof obj.text === "string") return { kind: "text", text: obj.text }
      if (typeof obj.delta === "string") return { kind: "text", text: obj.delta }
      if (typeof obj.content === "string") return { kind: "text", text: obj.content }
      return { kind: "ignore" }
    case "message":
      if (typeof obj.content === "string") return { kind: "text", text: obj.content }
      if (typeof obj.text === "string") return { kind: "text", text: obj.text }
      return { kind: "ignore" }
    case "done":
    case "complete":
    case "end":
      return { kind: "done" }
    default:
      // An unrecognised object with a single obvious text field is still a
      // delta; dropping it would silently truncate the answer.
      if (typeof obj.text === "string" && obj.text) return { kind: "text", text: obj.text }
      return { kind: "ignore" }
  }
}

// parseArenaLine(line) -> { kind, text, reasoning, message, finish, media, citations }
// kind: "text" | "reasoning" | "error" | "finish" | "media" | "citations"
//     | "ignore"
// An OpenAI-style chunk can carry both a reasoning and a text delta, so the
// return is one event or a list of them.
/**
 * @param {unknown} rawLine
 * @returns {import("./types.mjs").StreamEvent | import("./types.mjs").StreamEvent[]}
 */
export function parseArenaLine(rawLine) {
  let line = String(rawLine ?? "").trim()
  if (!line) return { kind: "ignore" }
  if (line.startsWith("data:")) line = line.slice(5).trim()
  if (!line) return { kind: "ignore" }

  /** @param {string} prefix */
  const body = (prefix) => line.slice(prefix.length).trim()

  if (line.startsWith("a0:")) {
    const text = parseJson(body("a0:"))
    return typeof text === "string" && text
      ? { kind: "text", text }
      : { kind: "ignore" }
  }

  if (line.startsWith("ag:")) {
    const reasoning = parseJson(body("ag:"))
    return typeof reasoning === "string" && reasoning
      ? { kind: "reasoning", reasoning }
      : { kind: "ignore" }
  }

  if (line.startsWith("a2:") || line.startsWith("ak:")) {
    const payload = body(line.slice(0, 3))
    // A media payload is opaque markdown-ready JSON; an unbounded one is a
    // memory risk, so an oversized payload is ignored, not buffered.
    if (byteLength(payload) > STREAM_LIMITS.maxMediaBytes) return { kind: "ignore" }
    const parsed = parseJson(payload)
    if (parsed == null) return { kind: "ignore" }
    // Media arrives as a markdown-ready payload; keep it opaque here and let
    // the adapter decide how to surface it.
    return { kind: "media", media: parsed, prefix: line.slice(0, 3) }
  }

  if (line.startsWith("ac:")) {
    const citations = parseJson(body("ac:"))
    // Citations are a list the site controls; cap it so one turn cannot
    // carry an unbounded array into the adapter.
    return Array.isArray(citations)
      ? { kind: "citations", citations: citations.slice(0, STREAM_LIMITS.maxCitations) }
      : { kind: "ignore" }
  }

  if (line.startsWith("a3:")) {
    const payload = body("a3:")
    const parsed = /** @type {Record<string, unknown>} */ (parseJson(payload) || {})
    const message =
      typeof parsed === "string"
        ? parsed
        : parsed.message || parsed.error || payload
    return { kind: "error", message: String(message || "Arena stream error") }
  }

  if (line.startsWith("ad:")) {
    const parsed = /** @type {Record<string, unknown>} */ (parseJson(body("ad:")) || {})
    return { kind: "finish", finish: String(parsed.finishReason || "stop") }
  }

  // OpenAI-style JSON chunk (proxied deployments).
  if (line.startsWith("{")) {
    const chunk = /** @type {Record<string, unknown>} */ (parseJson(line) || {})
    const choices = /** @type {Array<Record<string, unknown>>} */ (chunk.choices || [])
    const delta = /** @type {Record<string, unknown>} */ (choices[0]?.delta || {})
    if (delta && typeof delta === "object") {
      /** @type {import("./types.mjs").StreamEvent[]} */
      const parts = []
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        parts.push({ kind: "reasoning", reasoning: delta.reasoning_content })
      }
      if (typeof delta.content === "string" && delta.content) {
        parts.push({ kind: "text", text: delta.content })
      }
      if (parts.length) return parts
    }
    return { kind: "ignore" }
  }

  return { kind: "ignore" }
}

// --- OpenAI SSE writer -------------------------------------------------
//
// The bridge emits true OpenAI chunks without buffering the reply: magpie
// forwards them to the agent as they arrive.

/**
 * @param {string} id
 * @param {string} model
 * @param {Record<string, unknown>} delta
 * @param {string | null} [finish]
 * @returns {string}
 */
function completionChunk(id, model, delta, finish) {
  const chunk = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }]
  }
  return `data: ${JSON.stringify(chunk)}\n\n`
}

export function openAiSseWriter() {
  const id = `chatcmpl-${fingerprint(String(Math.random()) + String(Date.now()))}`
  return {
    id,
    /** @param {Record<string, unknown>} delta @param {string | null} [finish] */
    chunk(delta, finish) {
      return completionChunk(id, delta.__model ? String(delta.__model) : "model", delta, finish)
    },
    // The writer needs the model before the first chunk; the adapter sets it
    // once and the chunk helper reuses it.
    /** @param {string} model */
    setModel(model) {
      this.chunk = (/** @type {Record<string, unknown>} */ delta, /** @type {string | null} */ finish) => {
        const { __model, ...rest } = delta || {}
        return completionChunk(id, model, rest, finish)
      }
    },
    done() {
      return "data: [DONE]\n\n"
    }
  }
}

// Headers an upstream refusal carries that the client must still see.
// Rebuilding an error response used to drop every one of them, so a real
// `Retry-After: 1200` from the site became a bare 429 and magpie paced the
// account against its own defaults instead of the site's instruction.
const FORWARDED_ERROR_HEADERS = ["retry-after", "x-ratelimit-reset", "x-ratelimit-remaining", "x-ratelimit-limit"]

/**
 * @param {number} status
 * @param {unknown} message
 * @param {Response | null} [upstream]
 * @param {string} [code]
 * @returns {{ status: number, body: string, headers: Record<string, string> }}
 */
export function sseErrorResponse(status, message, upstream = null, code) {
  const body = {
    error: {
      // The message is scrubbed here, at the boundary: an adapter may pass
      // an upstream body fragment in, and a credential inside it must never
      // reach the client.
      message: safeErrorMessage(message || "Upstream request failed"),
      type: "upstream_error",
      code: code ?? status
    }
  }
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json" }
  for (const name of FORWARDED_ERROR_HEADERS) {
    const value = upstream?.headers?.get?.(name)
    if (value) headers[name] = value
  }
  return {
    status,
    body: JSON.stringify(body),
    headers
  }
}
