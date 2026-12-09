// Recommendation policy, separate from routing. Timing is sampled only on
// exact live IDs, from normal requests, and never includes request content.
const PROFILES = new Set(["general", "fast", "coding", "long-context"])
const MAX_TIMINGS = 64
const TIMING_TTL_MS = 60 * 60_000
const MIN_SAMPLES = 3
const MAX_TOKENS = 10_000_000

export function recommendationRequest(payload) {
  const input = payload === undefined ? {} : payload
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  const { profile = "general", minContext = 0, tools = false } = input
  if (!PROFILES.has(profile) || typeof tools !== "boolean" || !Number.isSafeInteger(minContext) ||
    minContext < 0 || minContext > MAX_TOKENS) return null
  return { profile, minContext, tools: tools || profile === "coding" }
}

export function observeResponseTime(timings, modelId, elapsedMs, now = Date.now()) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return
  const prior = timings.get(modelId)
  const current = prior && now - prior.at < TIMING_TTL_MS ? prior : null
  const duration = Math.min(elapsedMs, 600_000)
  timings.delete(modelId)
  timings.set(modelId, {
    samples: Math.min((current?.samples ?? 0) + 1, 100),
    ms: current ? current.ms * 0.75 + duration * 0.25 : duration,
    at: now
  })
  if (timings.size > MAX_TIMINGS) timings.delete(timings.keys().next().value)
}

export function recommendModels(models, timings, request, now = Date.now()) {
  const eligible = []
  const excluded = { tools: 0, context: 0 }
  for (const model of Object.values(models)) {
    if (!model?.id || model.id === "arena-direct") continue
    const rawLimit = model.limit?.context
    const context = Number.isSafeInteger(rawLimit) && rawLimit > 0 && rawLimit <= MAX_TOKENS ? rawLimit : null
    if (request.tools && model.tool_call !== true) {
      excluded.tools += 1
      continue
    }
    if (request.minContext && (!context || context < request.minContext)) {
      excluded.context += 1
      continue
    }
    const timing = timings?.get(model.id)
    const observed = timing && timing.samples >= MIN_SAMPLES && now - timing.at < TIMING_TTL_MS
    const result = { id: model.id, name: model.name, bridgeTools: model.tool_call === true, declaredContext: context }
    if (observed) result.responseReadyMs = Math.round(timing.ms)
    eligible.push(result)
  }

  // Sort is stable; ties and unknown performance preserve catalogue order.
  if (request.profile === "fast") {
    eligible.sort((a, b) => (a.responseReadyMs ?? Infinity) - (b.responseReadyMs ?? Infinity) || 0)
  } else if (request.profile === "long-context") {
    eligible.sort((a, b) => (b.declaredContext ?? 0) - (a.declaredContext ?? 0))
  }
  const ranking = request.profile === "fast" && eligible[0]?.responseReadyMs !== undefined ? "observed-response-ready"
    : request.profile === "long-context" && eligible[0]?.declaredContext ? "declared-context" : "catalogue-order"
  return { ranking, eligibleCount: eligible.length, excluded, models: eligible.slice(0, 5) }
}
