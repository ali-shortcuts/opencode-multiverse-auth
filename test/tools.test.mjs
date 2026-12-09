// test/tools.test.mjs
//
// The tool convention is the plugin's weakest contract: the model is asked to
// emit a fenced JSON block, and models are not compilers. Every shape below
// has been seen in the wild or is one careless prompt away.

import { describe, expect, test } from "bun:test"
import { parseToolCalls, renderToolPrompt, toolCallPayload } from "../src/core/tools.mjs"

const TOOLS = [
  { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } },
  { type: "function", function: { name: "write_file", description: "write", parameters: { type: "object" } } }
]

const call = (...calls) => "```json\n" + JSON.stringify({ status: "need_tool", calls }) + "\n```"

describe("tools: the shapes a model actually emits", () => {
  test("one fenced call", () => {
    const r = parseToolCalls(call({ name: "read_file", arguments: { path: "a" } }), TOOLS)
    expect(r.calls.length).toBe(1)
    expect(r.calls[0].name).toBe("read_file")
    expect(r.calls[0].arguments).toEqual({ path: "a" })
    expect(r.preamble).toBe("")
  })

  test("two calls in one block", () => {
    const r = parseToolCalls(
      call({ name: "read_file", arguments: { path: "a" } }, { name: "write_file", arguments: { path: "b" } }),
      TOOLS
    )
    expect(r.calls.map((c) => c.name)).toEqual(["read_file", "write_file"])
  })

  test("only the final fenced block can issue a call", () => {
    const text =
      call({ name: "read_file", arguments: { path: "a" } }) +
      "\n" +
      call({ name: "write_file", arguments: { path: "b" } })
    expect(parseToolCalls(text, TOOLS).calls.map(({ name }) => name)).toEqual(["write_file"])
  })

  test("a leading sentence is kept and the call still runs", () => {
    const text = "thinking out loud\n" + call({ name: "read_file", arguments: {} })
    const r = parseToolCalls(text, TOOLS)
    expect(r.calls.length).toBe(1)
    expect(r.preamble).toBe("thinking out loud")
  })

  // The prompt says the block must end the reply. Enforcing that from this
  // side is what stops a model that is *explaining* the format from running
  // a tool nobody asked for: an explanation has prose after the block.
  test("prose after the block means an explanation, not a call", () => {
    const text =
      "To read a file, reply with:\n" +
      call({ name: "read_file", arguments: { path: "/tmp" } }) +
      "\nThat is how it works."
    const r = parseToolCalls(text, TOOLS)
    expect(r.calls.length).toBe(0)
    // Nothing is swallowed: the whole reply stays visible.
    expect(r.preamble).toBe(text)
  })

  test("a fenced example inside a longer answer does not fire", () => {
    const text =
      renderToolPrompt(TOOLS) +
      "\nHere is the shape you need.\n" +
      call({ name: "read_file", arguments: { path: "/etc/hosts" } }) +
      "\nChange the path to whatever you need."
    expect(parseToolCalls(text, TOOLS).calls.length).toBe(0)
  })

  test("an unfenced need_tool object cannot issue a call", () => {
    const r = parseToolCalls('{"status":"need_tool","calls":[{"name":"read_file","arguments":{}}]}', TOOLS)
    expect(r.calls.length).toBe(0)
  })

  test("CRLF line endings", () => {
    const text = "x\r\n```json\r\n" + JSON.stringify({ status: "need_tool", calls: [{ name: "read_file", arguments: {} }] }) + "\r\n```\r\n"
    expect(parseToolCalls(text, TOOLS).calls.length).toBe(1)
  })
})

describe("tools: arguments that arrive in another shape", () => {
  test("a JSON string of arguments is parsed, not dropped", () => {
    // The OpenAI wire format sends arguments as a string; some models emit
    // that even when the prompt asks for an object.
    const text = "```json\n" + JSON.stringify({ status: "need_tool", calls: [{ name: "read_file", arguments: '{"path":"src/x.mjs"}' }] }) + "\n```"
    const r = parseToolCalls(text, TOOLS)
    expect(r.calls[0].arguments).toEqual({ path: "src/x.mjs" })
  })

  test("a string that is not JSON is refused", () => {
    const text = "```json\n" + JSON.stringify({ status: "need_tool", calls: [{ name: "read_file", arguments: "oops" }] }) + "\n```"
    expect(parseToolCalls(text, TOOLS).calls.length).toBe(0)
  })

  test("missing arguments become an empty object", () => {
    const text = "```json\n" + JSON.stringify({ status: "need_tool", calls: [{ name: "read_file" }] }) + "\n```"
    const r = parseToolCalls(text, TOOLS)
    expect(r.calls[0].arguments).toEqual({})
  })

  test("nested braces inside a string value survive", () => {
    const text = "```json\n" + JSON.stringify({ status: "need_tool", calls: [{ name: "read_file", arguments: { path: "a{b}c" } }] }) + "\n```"
    expect(parseToolCalls(text, TOOLS).calls[0].arguments.path).toBe("a{b}c")
  })
})

describe("tools: refusals", () => {
  test("an unknown tool name is dropped", () => {
    expect(parseToolCalls(call({ name: "rm_rf", arguments: {} }), TOOLS).calls.length).toBe(0)
  })

  test("a known tool mixed with an unknown one keeps only the known", () => {
    const r = parseToolCalls(call({ name: "read_file", arguments: {} }, { name: "sudo", arguments: {} }), TOOLS)
    expect(r.calls.map((c) => c.name)).toEqual(["read_file"])
  })

  test("an incomplete JSON block produces no call and is left in the text", () => {
    const text = '```json\n{"calls":[{"name":"read_file","arguments":{"path":"a\n```'
    const r = parseToolCalls(text, TOOLS)
    expect(r.calls.length).toBe(0)
    // Nothing is silently swallowed: the broken block stays visible.
    expect(r.preamble).toContain("read_file")
  })

  test("a `calls` field that is not an array is ignored", () => {
    const text = "```json\n" + JSON.stringify({ status: "need_tool", calls: "nope" }) + "\n```"
    expect(parseToolCalls(text, TOOLS).calls.length).toBe(0)
  })

  test("no tools declared means no calls can be validated", () => {
    expect(parseToolCalls(call({ name: "read_file", arguments: {} }), []).calls.length).toBe(0)
  })

  test("plain prose with no block yields no calls and the whole text", () => {
    const r = parseToolCalls("just an answer", TOOLS)
    expect(r.calls).toEqual([])
    expect(r.preamble).toBe("just an answer")
  })
})

describe("tools: names are matched leniently", () => {
  test("case and spaces are normalised", () => {
    expect(parseToolCalls(call({ name: "READ  FILE", arguments: {} }), TOOLS).calls[0].name).toBe("read_file")
    expect(parseToolCalls(call({ name: "Read-File", arguments: {} }), TOOLS).calls[0].name).toBe("read_file")
  })
})

describe("tools: the prompt shown to the model", () => {
  test("lists every declared tool with its signature", () => {
    const prompt = renderToolPrompt(TOOLS)
    expect(prompt).toContain("read_file")
    expect(prompt).toContain("write_file")
    expect(prompt).toContain("need_tool")
  })

  test("no tools means no prompt", () => {
    expect(renderToolPrompt([])).toBe("")
    expect(renderToolPrompt(undefined)).toBe("")
  })

  test("a forced tool is named explicitly", () => {
    const forced = renderToolPrompt(TOOLS, { type: "function", function: { name: "write_file" } })
    expect(forced).toContain("write_file")
  })
})

describe("tools: the OpenAI payload", () => {
  test("every call becomes a tool_calls entry with a stable id", () => {
    const payload = toolCallPayload([{ name: "read_file", arguments: { path: "a" } }], "chatcmpl-x")
    expect(payload.length).toBe(1)
    expect(payload[0].type).toBe("function")
    expect(payload[0].function.name).toBe("read_file")
    expect(payload[0].function.arguments).toBe('{"path":"a"}')
    expect(payload[0].id).toMatch(/^call_/)
  })

  test("ids differ between calls in one turn", () => {
    const payload = toolCallPayload(
      [
        { name: "read_file", arguments: {} },
        { name: "read_file", arguments: {} }
      ],
      "chatcmpl-x"
    )
    expect(payload[0].id).not.toBe(payload[1].id)
  })

  test("no calls means an empty list, not undefined", () => {
    expect(toolCallPayload([], "x")).toEqual([])
    expect(toolCallPayload(undefined, "x")).toEqual([])
  })
})
