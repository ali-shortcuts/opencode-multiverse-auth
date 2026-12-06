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

export async function* sseLines(body) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        yield buffer.slice(0, index).replace(/\r$/, "")
        buffer = buffer.slice(index + 1)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) yield buffer.replace(/\r$/, "")
  } finally {
    reader.releaseLock?.()
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// parseInfinallEvent(payload) -> { kind, text, model, context, message }
// kind: "text" | "model" | "context" | "error" | "done" | "ignore"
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
  const obj = parseJson(data)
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
export function parseArenaLine(rawLine) {
  let line = String(rawLine ?? "").trim()
  if (!line) return { kind: "ignore" }
  if (line.startsWith("data:")) line = line.slice(5).trim()
  if (!line) return { kind: "ignore" }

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
    const parsed = parseJson(body(line.slice(0, 3)))
    if (parsed == null) return { kind: "ignore" }
    // Media arrives as a markdown-ready payload; keep it opaque here and let
    // the adapter decide how to surface it.
    return { kind: "media", media: parsed, prefix: line.slice(0, 3) }
  }

  if (line.startsWith("ac:")) {
    const citations = parseJson(body("ac:"))
    return Array.isArray(citations)
      ? { kind: "citations", citations }
      : { kind: "ignore" }
  }

  if (line.startsWith("a3:")) {
    const payload = body("a3:")
    const parsed = parseJson(payload)
    const message =
      typeof parsed === "string"
        ? parsed
        : parsed?.message || parsed?.error || payload
    return { kind: "error", message: String(message || "Arena stream error") }
  }

  if (line.startsWith("ad:")) {
    const parsed = parseJson(body("ad:")) || {}
    return { kind: "finish", finish: String(parsed.finishReason || "stop") }
  }

  // OpenAI-style JSON chunk (proxied deployments).
  if (line.startsWith("{")) {
    const chunk = parseJson(line)
    const delta = chunk?.choices?.[0]?.delta
    if (delta && typeof delta === "object") {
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
    chunk(delta, finish) {
      return completionChunk(id, delta.__model || "model", delta, finish)
    },
    // The writer needs the model before the first chunk; the adapter sets it
    // once and the chunk helper reuses it.
    setModel(model) {
      this.chunk = (delta, finish) => {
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

export function sseErrorResponse(status, message, upstream = null) {
  const body = {
    error: {
      // The message is scrubbed here, at the boundary: an adapter may pass
      // an upstream body fragment in, and a credential inside it must never
      // reach the client.
      message: safeErrorMessage(message || "Upstream request failed"),
      type: "upstream_error",
      code: status
    }
  }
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
