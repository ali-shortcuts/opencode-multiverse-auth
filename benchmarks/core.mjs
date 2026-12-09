import { performance } from "node:perf_hooks"
import { extractModels } from "../src/core/models.mjs"
import { ModelRegistry } from "../dist/registry/model-registry.js"

const payload = { data: Array.from({ length: 2000 }, (_, index) => ({
  id: `fixture/model-${index}`,
  name: `Fixture ${index}`,
  context_length: 128000,
  top_provider: { max_completion_tokens: 8192 },
  supported_parameters: index % 2 ? ["tools"] : []
})) }

function measure(fn) {
  const started = performance.now()
  const value = fn()
  return { value, ms: Number((performance.now() - started).toFixed(3)) }
}

const parsed = measure(() => extractModels(payload))
let calls = 0
const registry = new ModelRegistry({
  ttlMs: 60_000,
  sources: { fixture: async () => {
    calls += 1
    return Object.values(parsed.value).map((model) => ({
      id: model.id,
      laneId: "fixture",
      contextWindow: model.limit.context,
      supportsToolCalls: model.tool_call,
      supportsReasoning: model.reasoning
    }))
  } }
})
const listed = measure(() => registry.getOrRefresh("fixture"))
await listed.value
const concurrentStarted = performance.now()
await Promise.all(Array.from({ length: 20 }, () => registry.getOrRefresh("fixture")))
const concurrentMs = Number((performance.now() - concurrentStarted).toFixed(3))

const result = {
  deterministic: true,
  models: Object.keys(parsed.value).length,
  parse2000ModelsMs: parsed.ms,
  firstListMs: listed.ms,
  concurrentListings: 20,
  concurrentListingMs: concurrentMs,
  refreshCalls: calls,
  singleFlight: calls === 1
}
console.log(JSON.stringify(result, null, 2))
if (result.models !== 2000 || !result.singleFlight) process.exitCode = 1
