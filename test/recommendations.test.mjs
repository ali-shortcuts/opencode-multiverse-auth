import { expect, test } from "bun:test"
import { observeResponseTime, recommendationRequest, recommendModels } from "../src/core/recommendations.mjs"

const models = {
  text: { id: "text", name: "Text", tool_call: false, limit: { context: 200_000 } },
  small: { id: "small", name: "Small", tool_call: true, limit: { context: 8_000 } },
  large: { id: "large", name: "Large", tool_call: true, limit: { context: 100_000 } },
  automatic: { id: "arena-direct", name: "Automatic", tool_call: true }
}

test("recommendations validate profiles and apply hard capability constraints before ranking", () => {
  for (const payload of [null, [], { profile: "unknown" }, { minContext: "42" }, { minContext: -1 }, { tools: "yes" }]) {
    expect(recommendationRequest(payload)).toBeNull()
  }
  const result = recommendModels(models, null, recommendationRequest({ profile: "coding", minContext: 32_000 }))
  expect(result.excluded).toEqual({ tools: 1, context: 1 })
  expect(result.models.map(({ id }) => id)).toEqual(["large"])
  const context = recommendModels(models, null, recommendationRequest({ profile: "long-context" }))
  expect(context.ranking).toBe("declared-context")
  expect(context.models.map(({ id }) => id)).toEqual(["text", "large", "small"])
})

test("speed recommendations use fresh, bounded observations rather than assuming unknown models are fast", () => {
  const timings = new Map()
  const rank = (now) => recommendModels(models, timings, recommendationRequest({ profile: "fast" }), now)
  observeResponseTime(timings, "large", 20, 1)
  observeResponseTime(timings, "large", 20, 2)
  expect(rank(2).ranking).toBe("catalogue-order")
  observeResponseTime(timings, "large", 60, 3)
  for (let i = 1; i <= 3; i++) observeResponseTime(timings, "small", 80, i)
  expect(rank(3)).toMatchObject({ ranking: "observed-response-ready", models: [
    { id: "large", responseReadyMs: 30 }, { id: "small", responseReadyMs: 80 }, { id: "text" }
  ] })
  expect(rank(3_600_004).ranking).toBe("catalogue-order")
  for (let i = 0; i < 80; i++) observeResponseTime(timings, `another-${i}`, 10, i)
  expect(timings.size).toBe(64)
  expect(rank(80).ranking).toBe("catalogue-order")
})
