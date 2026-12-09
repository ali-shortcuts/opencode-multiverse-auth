// test/usage.test.mjs
//
// Both lanes report `{ plan, windows: [] }` because neither has a usage
// endpoint. That is honest, but it is not the whole truth: the run stream
// reports `{"type":"context","used":N}` on every turn and the plugin used to
// parse it and throw it away. That is the only real usage number available,
// so it is now kept and surfaced.

import { describe, expect, test } from "bun:test"
import { recordContext, contextUsage, normaliseUsage } from "../src/core/usage.mjs"

const account = () => ({ state: new Map() })

describe("usage: the context reading", () => {
  test("a fresh account reports nothing rather than 0%", () => {
    expect(contextUsage(account())).toEqual({ plan: "Infinall", windows: [] })
  })

  test("one turn produces a context-window window", () => {
    const a = account()
    recordContext(a, 48_000)
    const usage = contextUsage(a)
    expect(usage.windows.length).toBe(1)
    expect(usage.windows[0].name).toBe("Context window")
    expect(usage.windows[0].used).toBe(24)
  })

  test("the peak is kept separately once a smaller turn follows", () => {
    const a = account()
    recordContext(a, 61_000)
    recordContext(a, 30_000)
    const windows = contextUsage(a).windows
    expect(windows.find((w) => w.name === "Context window").used).toBe(15)
    expect(windows.find((w) => w.name === "Context peak").used).toBe(30.5)
  })

  test("the percentage never exceeds 100", () => {
    const a = account()
    recordContext(a, 900_000)
    expect(contextUsage(a).windows[0].used).toBe(100)
  })

  test("the limit is configurable", () => {
    const a = account()
    recordContext(a, 50_000)
    expect(contextUsage(a, { contextLimit: 100_000 }).windows[0].used).toBe(50)
  })

  test("garbage readings are ignored, not stored", () => {
    const a = account()
    for (const bad of [0, -5, NaN, Infinity, "x", null, undefined]) recordContext(a, bad)
    expect(contextUsage(a).windows).toEqual([])
  })

  test("the turn counter advances", () => {
    const a = account()
    recordContext(a, 1000)
    recordContext(a, 2000)
    expect(a.state.get("contextUse").turns).toBe(2)
  })
})

describe("usage: the endpoint-shaped normaliser still works", () => {
  test("an explicit percentage is respected", () => {
    expect(normaliseUsage({ windows: [{ name: "Hourly", percent: 42 }] }).windows[0].used).toBe(42)
  })

  test("used/total is converted", () => {
    expect(normaliseUsage({ windows: [{ used: 30, total: 60 }] }).windows[0].used).toBe(50)
  })

  test("a reset time is carried through", () => {
    const at = "2026-12-06T00:00:00Z"
    expect(normaliseUsage({ windows: [{ percent: 10, resets_at: at }] }).windows[0].resetsAt).toBe(at)
  })

  test("nothing usable means no windows", () => {
    expect(normaliseUsage({}).windows).toEqual([])
    expect(normaliseUsage(null).windows).toEqual([])
  })
})
