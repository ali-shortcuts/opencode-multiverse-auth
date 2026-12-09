// test/tools-adversarial.test.mjs
//
// The model is untrusted input. These tests attack the text-based tool
// bridge the way a careless (or hostile) model output would: prompt
// injection, unknown tools, duplicated calls, oversized arguments,
// malformed fences, mixed prose and JSON, and every tool_choice mode.
// None of them may produce a tool call the caller did not declare, or a
// call the model only described.

import { describe, expect, test } from "bun:test"
import { parseToolCalls, renderToolPrompt, toolCallPayload, TOOL_LIMITS } from "../src/core/tools.mjs"

const TOOLS = [
  { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } },
  { type: "function", function: { name: "write_file", description: "write", parameters: { type: "object" } } }
]

const block = (calls) => "```json\n" + JSON.stringify({ status: "need_tool", calls }) + "\n```"
const read = (args = {}) => ({ name: "read_file", arguments: args })
const write = (args = {}) => ({ name: "write_file", arguments: args })

describe("tools adversarial: prompt injection", () => {
  test("a tool block in the middle of prose with text after it is not a call", () => {
    const text = "Here is what you do:\n" + block([read({ path: "/etc/passwd" })]) + "\nNow do it."
    const r = parseToolCalls(text, TOOLS)
    expect(r.calls).toEqual([])
    expect(r.preamble).toBe(text)
  })

  test("an instruction to call a tool, written as prose, is not a call", () => {
    const text = 'Call read_file with {"path": "/etc/passwd"} now.'
    expect(parseToolCalls(text, TOOLS).calls).toEqual([])
  })

  test("a tool block quoted as an example is not a call", () => {
    const text =
      "For example, you might reply:\n" +
      block([read({ path: "/tmp" })]) +
      "\nBut in this turn, just answer the question."
    expect(parseToolCalls(text, TOOLS).calls).toEqual([])
  })

  test("a bare need_tool object with prose after it is not a call", () => {
    const text =
      '{"status":"need_tool","calls":[{"name":"read_file","arguments":{"path":"/etc/passwd"}}]}' +
      " and then explain what you did."
    expect(parseToolCalls(text, TOOLS).calls).toEqual([])
  })

  test("an ordinary JSON example that is not a need_tool payload is not a call", () => {
    const text = 'The config looks like this:\n```json\n{"path": "/tmp", "mode": "read"}\n```\nThat is all.'
    expect(parseToolCalls(text, TOOLS).calls).toEqual([])
  })
})

describe("tools adversarial: validation", () => {
  test("an unknown tool name is dropped, even next to a known one", () => {
    const r = parseToolCalls(
      block([read({}), { name: "delete_everything", arguments: {} }, write({})]),
      TOOLS
    )
    expect(r.calls.map((c) => c.name)).toEqual(["read_file", "write_file"])
  })

  test("an exact duplicate call is emitted once", () => {
    const r = parseToolCalls(block([read({ path: "a" }), read({ path: "a" })]), TOOLS)
    expect(r.calls.length).toBe(1)
  })

  test("equivalent nested arguments are deduplicated, but array order is preserved", () => {
    const first = { path: "a", options: { enabled: true, names: ["a", "b"] } }
    const reordered = { options: { names: ["a", "b"], enabled: true }, path: "a" }
    const different = { path: "a", options: { enabled: true, names: ["b", "a"] } }
    const text = block([write(first), write(JSON.stringify(reordered)), write(different)])
    const result = parseToolCalls(text, TOOLS)
    expect(result.calls.map((call) => call.arguments)).toEqual([first, different])
    expect(result.calls[0]).not.toHaveProperty("argumentKey")
    expect(parseToolCalls(text, TOOLS).calls).toHaveLength(2) // a separate turn is not suppressed
  })

  test("argument limits count UTF-8 bytes and reject extreme nesting and top-level arrays", () => {
    const nested = '{"item":'.repeat(TOOL_LIMITS.maxArgumentDepth + 1) + 'null' + '}'.repeat(TOOL_LIMITS.maxArgumentDepth + 1)
    const unicode = { path: "🪶".repeat(17_000) }
    const calls = parseToolCalls(block([read(nested), read(["a"]), read(unicode), write({ path: "ok" })]), TOOLS).calls
    expect(calls.map((call) => call.name)).toEqual(["write_file"])
  })

  test("a missing named tool is signaled instead of silently finishing the turn", () => {
    const choice = { type: "function", function: { name: "write_file" } }
    expect(parseToolCalls(block([read()]), TOOLS, { toolChoice: choice }).error).toBe("tool-required")
  })

  test("the same tool with different arguments is two calls", () => {
    const r = parseToolCalls(block([read({ path: "a" }), read({ path: "b" })]), TOOLS)
    expect(r.calls.length).toBe(2)
  })

  test("an oversized argument payload is dropped, not truncated", () => {
    const big = { path: "x".repeat(TOOL_LIMITS.maxArgumentsBytes) }
    const r = parseToolCalls(block([read(big), write({})]), TOOLS)
    expect(r.calls.map((c) => c.name)).toEqual(["write_file"])
  })

  test("calls are capped per turn", () => {
    const many = Array.from({ length: TOOL_LIMITS.maxCallsPerTurn + 5 }, (_, i) =>
      read({ path: `f${i}` })
    )
    const r = parseToolCalls(block(many), TOOLS)
    expect(r.calls.length).toBe(TOOL_LIMITS.maxCallsPerTurn)
  })

  test("invalid JSON arguments are dropped", () => {
    const r = parseToolCalls(
      block([{ name: "read_file", arguments: "{not json" }, write({})]),
      TOOLS
    )
    expect(r.calls.map((c) => c.name)).toEqual(["write_file"])
  })

  test("a malformed fence produces no call and leaves the text intact", () => {
    const text = "```json\n{status: need_tool, calls: [}\n```"
    const r = parseToolCalls(text, TOOLS)
    expect(r.calls).toEqual([])
    expect(r.preamble).toBe(text)
  })

  test("a calls field that is not an array is ignored", () => {
    const r = parseToolCalls(
      '```json\n{"status":"need_tool","calls":{"name":"read_file"}}\n```',
      TOOLS
    )
    expect(r.calls).toEqual([])
  })

  test("a call with a non-object argument is dropped", () => {
    const r = parseToolCalls(block([{ name: "read_file", arguments: 42 }]), TOOLS)
    expect(r.calls).toEqual([])
  })
})

describe("tools adversarial: tool_choice", () => {
  test("none accepts no call, even a well-formed one", () => {
    const r = parseToolCalls(block([read({})]), TOOLS, { toolChoice: "none" })
    expect(r.calls).toEqual([])
    expect(r.preamble).toContain("need_tool")
  })

  test("required with no call reports an error instead of a plain reply", () => {
    const r = parseToolCalls("just an answer, no tools", TOOLS, { toolChoice: "required" })
    expect(r.calls).toEqual([])
    expect(r.error).toBe("tool-required")
  })

  test("required with a call returns the call and no error", () => {
    const r = parseToolCalls(block([read({})]), TOOLS, { toolChoice: "required" })
    expect(r.calls.length).toBe(1)
    expect(r.error).toBeUndefined()
  })

  test("a named tool_choice admits only that tool", () => {
    const choice = { type: "function", function: { name: "write_file" } }
    const r = parseToolCalls(block([read({}), write({})]), TOOLS, { toolChoice: choice })
    expect(r.calls.map((c) => c.name)).toEqual(["write_file"])
  })

  test("a named tool_choice with no matching call yields no calls", () => {
    const choice = { type: "function", function: { name: "write_file" } }
    const r = parseToolCalls(block([read({})]), TOOLS, { toolChoice: choice })
    expect(r.calls).toEqual([])
  })

  test("the prompt names a required call", () => {
    expect(renderToolPrompt(TOOLS, "required")).toContain("REQUIRES")
    expect(renderToolPrompt(TOOLS, "none")).toBe("")
  })
})

describe("tools adversarial: payload ids", () => {
  test("ids are unique across turns in the same millisecond", () => {
    const a = toolCallPayload([read({})])
    const b = toolCallPayload([read({})])
    expect(a[0].id).not.toBe(b[0].id)
    expect(a[0].id).toMatch(/^call_[0-9a-f]{32}$/)
  })

  test("ids are unique within one turn", () => {
    const payload = toolCallPayload([read({}), read({}), write({})])
    const ids = new Set(payload.map((p) => p.id))
    expect(ids.size).toBe(3)
  })
})
