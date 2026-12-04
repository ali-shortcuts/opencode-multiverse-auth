function pick(raw, keys, fallback) {
  for (const key of keys) {
    const value = key.split(".").reduce((acc, part) => acc?.[part], raw)
    if (value !== undefined && value !== null) return value
  }
  return fallback
}

export function modelLimit(raw = {}, defaults = {}) {
  const context = pick(
    raw,
    ["context_window", "contextWindow", "limit.context", "context_length", "max_input_tokens"],
    defaults.context ?? 200_000
  )
  const output = pick(
    raw,
    ["max_output_tokens", "maxOutputTokens", "limit.output", "max_tokens"],
    defaults.output ?? 32_000
  )
  return {
    context: Number(context) || defaults.context || 200_000,
    output: Number(output) || defaults.output || 32_000
  }
}

export function normaliseModel(raw, defaults = {}) {
  if (!raw || typeof raw !== "object") return null
  const id = String(pick(raw, ["id", "model", "slug", "name"], "")).trim()
  if (!id) return null

  const modalities = pick(raw, ["modalities", "input_modalities"], []) || []
  const seesImages =
    Array.isArray(modalities) &&
    modalities.some((m) => String(m).includes("image"))

  return [id, {
    id,
    name: String(pick(raw, ["display_name", "displayName", "name", "label"], id)),
    limit: modelLimit(raw, defaults.limit),
    tool_call: Boolean(
      pick(
        raw,
        ["tool_call", "tool_calls", "capabilities.tool_call", "supports_tools"],
        defaults.tool_call ?? true
      )
    ),
    reasoning: Boolean(
      pick(
        raw,
        ["reasoning", "capabilities.reasoning", "supports_reasoning"],
        defaults.reasoning ?? false
      )
    ),
    attachment: Boolean(
      pick(
        raw,
        ["attachment", "capabilities.vision", "supports_vision"],
        seesImages || defaults.attachment || false
      )
    )
  }]
}

export function extractModels(payload, defaults = {}) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : Array.isArray(payload?.results)
          ? payload.results
          : []

  return Object.fromEntries(
    list.map((raw) => normaliseModel(raw, defaults)).filter(Boolean)
  )
}
