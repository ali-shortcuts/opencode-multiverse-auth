import { openrouterAdapter } from "./openrouter.mjs"

const gemmaFallback = Object.fromEntries(
  Object.entries(openrouterAdapter.fallbackModels || {}).filter(([id]) => id.startsWith("google/gemma-"))
)

export const gemmaOpenrouterAdapter = {
  ...openrouterAdapter,
  id: "gemma-openrouter",
  label: "Gemma models via OpenRouter",
  kind: "upstream-alias",
  executable: true,
  fallbackModels: gemmaFallback,
  mapModels(payload, defaults) {
    const models = openrouterAdapter.mapModels(payload, defaults)
    return Object.fromEntries(Object.entries(models).filter(([id, model]) =>
      id.startsWith("google/gemma-") || /\bgemma\b/i.test(String(model?.name || ""))
    ))
  }
}
