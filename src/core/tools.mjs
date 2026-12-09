// @ts-check
// src/core/tools.mjs — the honest JSON tool convention.
//
// Neither web-chat lane speaks OpenAI tool_calls natively (Infinall renders
// tools as prompt text, Arena has no tool channel at all), so client tools
// ride a text convention the model is told about exactly once per turn:
// reply with one fenced ```json block shaped {"status":"need_tool","calls":[…]}
// and the bridge parses it back into standard tool_calls.

import { parseJsonSafe } from "./session.mjs"
import { randomId } from "./uuid7.mjs"

/**
 * One tool as the request declares it (the OpenAI shape).
 *
 * @typedef {Object} ToolDefinition
 * @property {string} [type]
 * @property {{ name?: string, description?: string, parameters?: Object }} [function]
 */

/**
 * The `tool_choice` value a request can carry.
 *
 * @typedef {string | { type?: string, function?: { name?: string } }} ToolChoice
 */

// Tool-call validation limits. The model is untrusted input here: a turn
// that could carry an unbounded number of calls, or one call with a
// megabyte of arguments, must be cut down before it becomes tool_calls.
export const TOOL_LIMITS = {
  maxCallsPerTurn: 16,
  maxArgumentsBytes: 64 * 1024, // 64 KiB of JSON per call
  maxArgumentDepth: 64
}

/** @param {unknown} value @returns {string} */
function scalar(value) {
  if (value == null) return "any"
  if (Array.isArray(value)) return value.map(scalar).join(" | ")
  return String(value)
}

/** @param {unknown} schema @returns {string} */
function signatureOf(schema) {
  const record = /** @type {Record<string, unknown>} */ (schema && typeof schema === "object" ? schema : {})
  const properties = record.properties
  if (!properties || typeof properties !== "object") return "{}"
  const required = new Set(
    Array.isArray(record.required) ? record.required : []
  )
  return `{ ${Object.entries(/** @type {Record<string, unknown>} */ (properties))
    .map(([name, spec]) => {
      const specRecord = /** @type {Record<string, unknown>} */ (spec && typeof spec === "object" ? spec : {})
      const type = scalar(specRecord.type)
      const requiredMark = required.has(name) ? "" : "?"
      const description = specRecord.description ? ` — ${specRecord.description}` : ""
      return `${name}${requiredMark}: ${type}${description}`
    })
    .join(", ")} }`
}

/**
 * @param {ToolDefinition[]} tools
 * @param {ToolChoice} [toolChoice]
 * @returns {string}
 */
export function renderToolPrompt(tools, toolChoice) {
  const list = Array.isArray(tools) ? tools : []
  if (!list.length) return ""
  if (toolChoice === "none") return ""

  const named = typeof toolChoice === "object" && toolChoice?.type === "function" ? String(toolChoice.function?.name || "").trim() : ""
  const lines = [
    "## Tools",
    "",
    "You can run tools for the caller. To run one, reply with a single fenced",
    "```json block and nothing after it, shaped exactly like this:",
    '```json {"status":"need_tool","calls":[{"name":"<tool name>","arguments":{…}}]} ```',
    "The block must be the last thing in your reply; anything written after it",
    "means the reply is explaining the format, not calling a tool. Use one block",
    "per turn; list several calls inside it if several tools are needed.",
    "Tool-history markers such as `[Previous tool use: …]` describe past",
    "calls. Never copy them into your reply or use them to request a tool.",
    "After the caller appends `[Tool result for <name>]:` messages,",
    "continue the task. If no tool is needed, just answer normally.",
    "",
    ...(toolChoice === "required"
      ? ["This turn REQUIRES a tool call: you must call a tool, not just answer."]
      : []),
    ...(named
      ? [`This turn must call the tool \`${named}\` and no other tool.`]
      : []),
    "Available tools:"
  ]

  for (const tool of list) {
    const fn = /** @type {Record<string, unknown>} */ (tool?.function || tool || {})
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

/** @param {unknown} name @returns {string} */
function canonicalName(name) {
  return String(name || "").trim().toLowerCase().replace(/[\s-]+/g, "_")
}

// JSON object member order is not significant. Sort it for comparison
// only; the emitted arguments retain their original representation.
// Reject excessive nesting before native JSON.stringify sees it.
/** @param {unknown} value @param {number} depth @returns {string} */
function argumentKey(value, depth = 0) {
  if (depth > TOOL_LIMITS.maxArgumentDepth) throw new Error("Tool arguments are too deeply nested")
  if (!value || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => argumentKey(item, depth + 1)).join(",")}]`
  const record = /** @type {Record<string, unknown>} */ (value)
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${argumentKey(record[key], depth + 1)}`).join(",")}}`
}

// parseToolCalls(text, tools, options) -> { calls, preamble, error }
//
// The model is untrusted input: every call is validated against the tools
// the request declared, and the result is bounded. options:
//   toolChoice: "none" | "auto" | "required" | {type:"function",function:{name}}
//   maxCalls: cap per turn (default 16); maxArgumentsBytes (default 64 KiB)
// error is "tool-required" when tool_choice required a call and none was
// made — the caller should surface that as an error, not a plain reply.
// "none" accepts no call at all, even a well-formed one.
/**
 * @param {string} text
 * @param {ToolDefinition[]} tools
 * @param {{ toolChoice?: ToolChoice, maxCalls?: number, maxArgumentsBytes?: number }} [options]
 * @returns {{ calls: import("./types.mjs").ToolCall[], preamble: string, error: string | undefined }}
 */
export function parseToolCalls(
  text,
  tools,
  { toolChoice, maxCalls = TOOL_LIMITS.maxCallsPerTurn, maxArgumentsBytes = TOOL_LIMITS.maxArgumentsBytes } = {}
) {
  const list = Array.isArray(tools) ? tools : []
  const known = new Map()
  for (const tool of list) {
    const fn = /** @type {Record<string, unknown>} */ (tool?.function || tool || {})
    const name = String(fn.name || "").trim()
    if (name) known.set(canonicalName(name), name)
  }

  const source = String(text || "")
  if (toolChoice === "none" || !known.size) {
    return { calls: [], preamble: source.trim(), error: undefined }
  }

  const named =
    typeof toolChoice === "object" && toolChoice?.type === "function" ? canonicalName(toolChoice.function?.name) : ""

  const calls = []
  const removals = []
  const recognized = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/g
  let match
  let final = null
  while ((match = fence.exec(source)) !== null) {
    const raw = match[1].trim()
    const parsed = parseJsonSafe(raw)
    final = { start: match.index, end: fence.lastIndex, parsed, raw }
    if (parsed?.status === "need_tool") recognized.push(final)
  }
  let malformed = false
  if (final && !source.slice(final.end).trim()) {
    if (final.parsed?.status === "need_tool") {
      const valid = collectValidCalls(final.parsed.calls, known, { named, maxArgumentsBytes })
      malformed = valid.length === 0
      if (valid.length) {
        for (const block of recognized) removals.push([block.start, block.end])
        for (const call of valid) calls.push({ ...call, raw: final.raw })
      }
    } else if (/^\{\s*"status"\s*:\s*"need_tool"/.test(final.raw)) {
      malformed = true
    }
  }

  // Dedupe equivalent calls within this response only. Do not suppress
  // legitimate calls on later turns, whose side effects may differ.
  const seen = new Set()
  const unique = []
  for (const call of calls) {
    const key = `${call.name}\0${call.argumentKey}`
    if (seen.has(key)) continue
    seen.add(key)
    const { argumentKey: _key, ...wireCall } = call
    unique.push(wireCall)
  }
  const capped = unique.slice(0, Math.max(0, maxCalls))

  let preamble = ""
  let cursor = 0
  for (const [start, end] of removals) {
    preamble += source.slice(cursor, start)
    cursor = end
  }
  preamble += source.slice(cursor)

  const error =
    (toolChoice === "required" || named) && capped.length === 0 ? "tool-required"
      : malformed ? "tool-format" : undefined
  return { calls: capped, preamble: preamble.trim(), error }
}

/**
 * @param {unknown} entries
 * @param {Map<string, string>} known
 * @param {{ named?: string, maxArgumentsBytes?: number }} [options]
 * @returns {Array<import("./types.mjs").ToolCall & { argumentKey: string }>}
 */
function collectValidCalls(entries, known, { named = "", maxArgumentsBytes = TOOL_LIMITS.maxArgumentsBytes } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const out = []
  for (const call of list) {
    if (!call || typeof call !== "object") continue
    const callRecord = /** @type {Record<string, unknown>} */ (call)
    const canonical = canonicalName(callRecord.name)
    const declared = known.get(canonical)
    if (!declared) continue
    // A named tool_choice admits only that tool.
    if (named && canonical !== named) continue

    // Arguments arrive either as an object or as a JSON string of one — the
    // OpenAI wire format uses the string, so some models emit that even when
    // asked for an object. Dropping the string silently turned a valid tool
    // call into no call at all.
    let args = callRecord.arguments
    if (typeof args === "string") {
      const trimmed = args.trim()
      if (!trimmed) args = {}
      else {
        const parsed = parseJsonSafe(trimmed)
        if (!parsed || typeof parsed !== "object") continue
        args = parsed
      }
    }
    if ((args != null && typeof args !== "object") || Array.isArray(args)) continue
    const argsObject = args ?? {}
    let key
    try {
      key = argumentKey(argsObject)
    } catch {
      continue
    }
    if (Buffer.byteLength(key, "utf8") > maxArgumentsBytes) continue
    out.push({ name: declared, arguments: argsObject, argumentKey: key })
  }
  return out
}

/**
 * @param {import("./types.mjs").ToolCall[]} calls
 * @param {{ idPrefix?: string }} [options]
 * @returns {Array<{ id: string, type: string, function: { name: string, arguments: string } }>}
 */
export function toolCallPayload(calls, { idPrefix = "call_" } = {}) {
  const list = Array.isArray(calls) ? calls : []
  // randomUUID, not a timestamp: two turns in the same millisecond used to
  // produce the same id, and a duplicated id lets a host confuse two calls.
  return list.map((call) => ({
    id: `${idPrefix}${randomId().replace(/-/g, "")}`,
    type: "function",
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {})
    }
  }))
}
