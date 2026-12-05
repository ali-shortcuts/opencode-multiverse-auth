// src/core/tools.mjs — the honest JSON tool convention.
//
// Neither web-chat lane speaks OpenAI tool_calls natively (Infinall renders
// tools as prompt text, Arena has no tool channel at all), so client tools
// ride a text convention the model is told about exactly once per turn:
// reply with one fenced ```json block shaped {"status":"need_tool","calls":[…]}
// and the bridge parses it back into standard tool_calls.

import { parseJsonSafe } from "./session.mjs"

function scalar(value) {
  if (value == null) return "any"
  if (Array.isArray(value)) return value.map(scalar).join(" | ")
  return String(value)
}

function signatureOf(schema) {
  const properties = schema?.properties
  if (!properties || typeof properties !== "object") return "{}"
  const required = new Set(
    Array.isArray(schema.required) ? schema.required : []
  )
  return `{ ${Object.entries(properties)
    .map(([name, spec]) => {
      const type = scalar(spec?.type)
      const requiredMark = required.has(name) ? "" : "?"
      const description = spec?.description ? ` — ${spec.description}` : ""
      return `${name}${requiredMark}: ${type}${description}`
    })
    .join(", ")} }`
}

export function renderToolPrompt(tools, toolChoice) {
  const list = Array.isArray(tools) ? tools : []
  if (!list.length) return ""
  if (toolChoice === "none") return ""

  const lines = [
    "## Tools",
    "",
    "You can run tools for the caller. To run one, reply with a single fenced",
    "```json block and nothing after it, shaped exactly like this:",
    '```json {"status":"need_tool","calls":[{"name":"<tool name>","arguments":{…}}]} ```',
    "The block must be the last thing in your reply; anything written after it",
    "means the reply is explaining the format, not calling a tool. Use one block",
    "per turn; list several calls inside it if several tools are needed.",
    "After the caller appends `[Tool result for <name>]:` messages,",
    "continue the task. If no tool is needed, just answer normally.",
    "",
    "Available tools:"
  ]

  for (const tool of list) {
    const fn = tool?.function || tool || {}
    const name = String(fn.name || "").trim()
    if (!name) continue
    const description = String(fn.description || "").trim()
    lines.push(
      `- ${name}${description ? `: ${description}` : ""}` +
        (fn.parameters ? ` Parameters: ${signatureOf(fn.parameters)}` : "")
    )
  }

  return lines.join("\n")
}

function canonicalName(name) {
  return String(name || "").trim().toLowerCase().replace(/[\s-]+/g, "_")
}

// parseToolCalls(text, tools) -> { calls: [{name, arguments, raw}], preamble }
// Calls are validated against the declared tools; unknown names and
// non-object arguments are dropped so a chatty model cannot invent tools.
export function parseToolCalls(text, tools) {
  const list = Array.isArray(tools) ? tools : []
  const known = new Map()
  for (const tool of list) {
    const fn = tool?.function || tool || {}
    const name = String(fn.name || "").trim()
    if (name) known.set(canonicalName(name), name)
  }

  const calls = []
  const removals = []
  const source = String(text || "")
  const candidates = []

  // Fenced blocks first: remember the whole fence so it can be cut from the
  // preamble afterwards.
  const fence = /```(?:json)?\s*([\s\S]*?)```/g
  let match
  while ((match = fence.exec(source)) !== null) {
    const parsed = parseJsonSafe(match[1].trim())
    if (!parsed || typeof parsed !== "object") continue
    if (parsed.status !== "need_tool" && !Array.isArray(parsed.calls)) continue
    const valid = collectValidCalls(parsed.calls, known)
    if (!valid.length) continue
    candidates.push({ start: match.index, end: match.index + match[0].length, valid, raw: match[1].trim() })
  }

  // A bare need_tool object without a fence (models forget the fence).
  if (!candidates.length) {
    const bare = source.match(/\{\s*"status"\s*:\s*"need_tool"[\s\S]*\}/)
    if (bare) {
      const parsed = parseJsonSafe(bare[0])
      const valid = parsed ? collectValidCalls(parsed.calls, known) : []
      if (valid.length) {
        candidates.push({ start: bare.index, end: bare.index + bare[0].length, valid, raw: bare[0] })
      }
    }
  }

  // The prompt tells the model to reply with the block "and nothing after
  // it". Honour that from this side too: a model explaining the format
  // writes the same JSON with prose after it, and executing that "call"
  // runs a tool nobody asked for. So take the run of blocks that starts at
  // the first candidate and ends where the trailing text begins, and accept
  // it only when nothing but whitespace follows the last one.
  if (candidates.length) {
    const accepted = []
    let tail = source.slice(candidates[0].end)
    accepted.push(candidates[0])
    for (const next of candidates.slice(1)) {
      const between = source.slice(accepted.at(-1).end, next.start)
      if (between.trim()) break
      accepted.push(next)
      tail = source.slice(next.end)
    }
    if (!tail.trim()) {
      for (const block of accepted) {
        removals.push([block.start, block.end])
        for (const call of block.valid) calls.push({ ...call, raw: block.raw })
      }
    }
  }

  let preamble = ""
  let cursor = 0
  for (const [start, end] of removals) {
    preamble += source.slice(cursor, start)
    cursor = end
  }
  preamble += source.slice(cursor)

  return { calls, preamble: preamble.trim() }
}

function collectValidCalls(entries, known) {
  const list = Array.isArray(entries) ? entries : []
  const out = []
  for (const call of list) {
    if (!call || typeof call !== "object" || !known.has(canonicalName(call.name))) continue

    // Arguments arrive either as an object or as a JSON string of one — the
    // OpenAI wire format uses the string, so some models emit that even when
    // asked for an object. Dropping the string silently turned a valid tool
    // call into no call at all.
    let args = call.arguments
    if (typeof args === "string") {
      const trimmed = args.trim()
      if (!trimmed) args = {}
      else {
        const parsed = parseJsonSafe(trimmed)
        if (!parsed || typeof parsed !== "object") continue
        args = parsed
      }
    }
    if (args != null && typeof args !== "object") continue

    out.push({
      name: known.get(canonicalName(call.name)),
      arguments: args && Object.keys(args).length ? args : {}
    })
  }
  return out
}

export function toolCallPayload(calls, { idPrefix = "call_" } = {}) {
  const list = Array.isArray(calls) ? calls : []
  return list.map((call, index) => ({
    id: `${idPrefix}${Date.now().toString(36)}${index}`,
    type: "function",
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {})
    }
  }))
}
