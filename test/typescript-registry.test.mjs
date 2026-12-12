import { describe, expect, test } from "bun:test"
import { ModelRegistry } from "../dist/registry/model-registry.js"
import { extractModels } from "../src/core/models.mjs"

const payload = {
  data: [
    { id: "google/gemma-test", name: "Gemma", context_length: 8192, top_provider: { max_completion_tokens: 4096 }, supported_parameters: ["reasoning"] },
    { id: "openai/tool-test", name: "Tool", context_length: 16384, top_provider: { max_completion_tokens: 2048 }, supported_parameters: ["tools"] }
  ]
}

describe("TypeScript registry contract", () => {
  test("uses the same fixture model IDs and capability semantics as legacy normalisation", async () => {
    const legacy = extractModels(payload)
    const registry = new ModelRegistry({
      sources: {
        fixture: async () => Object.values(legacy).map((model) => ({
          id: model.id,
          laneId: "fixture",
          displayName: model.name,
          contextWindow: model.limit.context,
          supportsImages: model.attachment,
          supportsToolCalls: model.tool_call,
          supportsReasoning: model.reasoning
        }))
      }
    })
    const models = await registry.getOrRefresh("fixture")
    expect(models.map(({ id }) => id)).toEqual(Object.keys(legacy))
    expect(models.map(({ supportsToolCalls, supportsReasoning }) => ({ supportsToolCalls, supportsReasoning }))).toEqual([
      { supportsToolCalls: false, supportsReasoning: false },
      { supportsToolCalls: false, supportsReasoning: false }
    ])
  })

  test("single-flights concurrent refreshes for one lane and keeps the last good list", async () => {
    let calls = 0
    let fail = false
    const registry = new ModelRegistry({
      ttlMs: 0,
      sources: { fixture: async () => {
        calls += 1
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (fail) throw new Error("fixture unavailable")
        return [{ id: "fixture-model", laneId: "fixture" }]
      } }
    })
    const first = await Promise.all(Array.from({ length: 20 }, () => registry.getOrRefresh("fixture")))
    expect(calls).toBe(1)
    expect(first.every((models) => models[0]?.id === "fixture-model")).toBe(true)
    fail = true
    const stale = await registry.getOrRefresh("fixture")
    expect(calls).toBe(2)
    expect(stale).toEqual([{ id: "fixture-model", laneId: "fixture" }])
  })

  test("returned refresh, model and snapshot arrays cannot mutate the last-good cache", async () => {
    const registry = new ModelRegistry({
      sources: { fixture: async () => [{
        id: "fixture-model", laneId: "fixture", metadata: { source: "live" }
      }] }
    })
    const expected = [{ id: "fixture-model", laneId: "fixture", metadata: { source: "live" } }]
    const refreshed = await registry.refreshLane("fixture")
    refreshed[0].id = "corrupted"
    refreshed[0].metadata.source = "corrupted"
    const listed = registry.getModels("fixture")
    listed[0].id = "corrupted-again"
    listed[0].metadata.source = "corrupted-again"
    const snapshot = registry.snapshot()
    snapshot.fixture[0].id = "snapshot-corruption"
    snapshot.fixture[0].metadata.source = "snapshot-corruption"
    expect(registry.getModels("fixture")).toEqual(expected)
  })

  test("refreshAll isolates lane failures and timestamps diagnostics with the injected clock", async () => {
    const now = Date.UTC(2026, 11, 9, 12)
    const registry = new ModelRegistry({
      clock: () => now,
      sources: {
        healthy: async () => [{ id: "healthy-model", laneId: "healthy" }],
        unavailable: async () => { throw new Error("fixture unavailable") }
      }
    })
    await expect(registry.refreshAll()).resolves.toBeUndefined()
    expect(registry.laneIds()).toEqual(["healthy", "unavailable"])
    expect(registry.lastGoodAt("healthy")).toBe(now)
    expect(registry.isFresh("healthy")).toBe(true)
    expect(registry.lastError("unavailable")).toEqual({
      message: "fixture unavailable", at: new Date(now).toISOString()
    })
    expect(await registry.refreshLane("unknown")).toEqual([])
    expect(registry.snapshot()).toEqual({ healthy: [{ id: "healthy-model", laneId: "healthy" }] })
  })

  test("prototype-named lanes remain data and unknown inherited names are not sources", async () => {
    const sources = {}
    Object.defineProperty(sources, "__proto__", {
      configurable: true,
      enumerable: true,
      value: async () => [{ id: "special-model", laneId: "__proto__" }],
      writable: true
    })
    const registry = new ModelRegistry({ sources })
    expect(registry.laneIds()).toEqual(["__proto__"])
    expect(await registry.refreshLane("toString")).toEqual([])
    expect(registry.lastError("toString")).toBeUndefined()
    await registry.refreshAll()
    const snapshot = registry.snapshot()
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype)
    expect(Object.hasOwn(snapshot, "__proto__")).toBe(true)
    expect(snapshot.__proto__).toEqual([{ id: "special-model", laneId: "__proto__" }])
  })
})
