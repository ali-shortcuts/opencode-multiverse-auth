const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/

export function validModelId(value) {
  return typeof value === "string" && MODEL_ID.test(value)
}

function pick(raw, keys, fallback) {
  for (const key of keys) {
    const value = key.split(".").reduce((acc, part) => acc?.[part], raw)
    if (value !== undefined && value !== null) return value
  }
  return fallback
}

export function modelLimit(raw = {}, defaults = {}) {
  const context = pick(raw, ["context_window", "contextWindow", "limit.context", "context_length", "max_input_tokens"], defaults.context ?? 200_000)
  const output = pick(raw, ["max_output_tokens", "maxOutputTokens", "limit.output", "max_tokens"], defaults.output ?? 32_000)
  return { context: Number(context) || defaults.context || 200_000, output: Number(output) || defaults.output || 32_000 }
}

export function normaliseModel(raw, defaults = {}) {
  if (!raw || typeof raw !== "object") return null
  const id = String(pick(raw, ["id", "model", "slug", "name"], "")).trim()
  if (!validModelId(id)) return null
  const modalities = pick(raw, ["modalities", "input_modalities"], []) || []
  const seesImages = Array.isArray(modalities) && modalities.some((m) => String(m).includes("image"))
  return [id, {
    id,
    name: String(pick(raw, ["display_name", "displayName", "name", "label"], id)),
    limit: modelLimit(raw, defaults.limit),
    tool_call: Boolean(pick(raw, ["tool_call", "tool_calls", "capabilities.tool_call", "supports_tools"], defaults.tool_call ?? false)),
    reasoning: Boolean(pick(raw, ["reasoning", "capabilities.reasoning", "supports_reasoning"], defaults.reasoning ?? false)),
    attachment: Boolean(pick(raw, ["attachment", "capabilities.vision", "supports_vision"], seesImages || defaults.attachment || false))
  }]
}

export function annotateModels(models, source, { verifiedAt = Date.now(), executable = true } = {}) {
  return Object.fromEntries(Object.entries(models || {}).filter(([id, model]) => validModelId(id) && model && typeof model === "object").slice(0, 2000).map(([id, model]) => [id, {
    ...model,
    source,
    verifiedAt,
    executable,
    capabilities: {
      text: true,
      image: Boolean(model.attachment),
      tools: Boolean(model.tool_call),
      reasoning: Boolean(model.reasoning)
    }
  }]))
}

export function extractModels(payload, defaults = {}) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : Array.isArray(payload?.results) ? payload.results : []
  return Object.fromEntries(list.slice(0, 2000).map((raw) => normaliseModel(raw, defaults)).filter(Boolean))
}

export function indexModelNames(models) {
  const names = new Map()
  for (const entry of Object.values(models || {})) {
    for (const value of [entry.id, entry.alias, entry.name]) {
      if (!value) continue
      const key = value.trim().toLowerCase()
      if (!names.has(key)) names.set(key, entry)
      else if (names.get(key) !== entry) names.set(key, null)
    }
  }
  return names
}

export function resolveCatalogueModel(account, requested, fallback) {
  const models = account.state.get("catalogue")
  const names = account.state.get("catalogueByName")
  const key = requested.toLowerCase()
  if (models && Object.hasOwn(models, requested)) return models[requested]
  if (names?.has(key)) return names.get(key)
  if (!fallback) return undefined
  if (Object.hasOwn(fallback, requested)) return fallback[requested]
  return indexModelNames(fallback).get(key)
}

export async function readModelCatalogue(response, signal, maxBytes = 4 * 1024 * 1024) {
  if (!response.body) return null
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const onAbort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener("abort", onAbort, { once: true })
  let size = 0
  let text = ""
  let done = false
  try {
    while (!done) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      signal.throwIfAborted()
      done = chunk.done
      if (done) break
      size += chunk.value.byteLength
      if (size > maxBytes) return null
      text += decoder.decode(chunk.value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    signal.removeEventListener("abort", onAbort)
    if (!done) onAbort()
    reader.releaseLock()
  }
}
