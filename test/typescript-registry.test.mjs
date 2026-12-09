import { describe, expect, test } from "bun:test"
import { ModelRegistry } from "../dist/registry/model-registry.js"
import { openrouterAdapter } from "../src/adapters/openrouter.mjs"

const payload = {
  data: [
    { id: "google/gemma-test", name: "Gemma", context_length: 8192, top_provider: { max_completion_tokens: 4096 }, supported_parameters: ["reasoning"] },
    { id: "openai/tool-test", name: "Tool", context_length: 16384, top_provider: { max_completion_tokens: 2048 }, supported_parameters: ["tools"] }
  ]
}

describe("TypeScript registry contract", () => {
  test("uses the same fixture model IDs and capability semantics as legacy normalisation", async () => {
    const legacy = openrouterAdapter.mapModels(payload)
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
      { supportsToolCalls: false, supportsReasoning: true },
      { supportsToolCalls: true, supportsReasoning: false }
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
})
