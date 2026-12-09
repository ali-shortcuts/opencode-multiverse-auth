// src/core/probe.mjs
//
// Discovers an unknown OpenAI-compatible contract once per account,
// then caches the answer. Costs at most four small GETs, one time.

import { fetchWithRedirects } from "./http.mjs"

const AUTH_SCHEMES = ["bearer", "x-api-key"]
const BASE_CANDIDATES = ["", "/v1", "/api/v1", "/openai/v1"]
const MODEL_PATHS = ["/models", "/v1/models", "/model/list"]

async function tryOnce(url, token, scheme, timeoutMs) {
  const headers = new Headers({ accept: "application/json" })
  if (scheme === "x-api-key") headers.set("x-api-key", token)
  else headers.set("authorization", `Bearer ${token}`)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchWithRedirects(fetch, url, {
      method: "GET", headers, signal: controller.signal
    })
    const type = response.headers.get("content-type") || ""
    if (!response.ok) return { ok: false, status: response.status }
    if (!type.includes("json")) return { ok: false, reason: "not json" }
    return { ok: true, body: await response.json() }
  } catch (error) {
    return { ok: false, reason: error?.message }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Returns a contract the adapter can use, or null when nothing answers.
 *   { apiBase, modelsPath, authScheme, modelCount }
 * Runs once per account, cached by the registry for the host's lifetime.
 */
export async function probeContract({ origin, token, timeoutMs = 8000, log }) {
  const root = new URL(origin)
  const base = `${root.origin}${root.pathname.replace(/\/+$/, "")}`

  for (const scheme of AUTH_SCHEMES) {
    for (const suffix of BASE_CANDIDATES) {
      for (const path of MODEL_PATHS) {
        const apiBase = `${base}${suffix}`.replace(/\/$/, "")
        const url = `${apiBase}${path}`
        if (url.includes("/v1/v1/")) continue

        const candidate = new URL(url)
        if (candidate.origin !== root.origin) continue
        const result = await tryOnce(url, token, scheme, timeoutMs)
        if (!result.ok) continue

        const list =
          result.body?.data || result.body?.models ||
          result.body?.results || (Array.isArray(result.body) ? result.body : null)
        if (!Array.isArray(list)) continue

        log?.debug(`contract found: ${apiBase}${path} via ${scheme}`)
        return {
          apiBase,
          modelsPath: path,
          authScheme: scheme,
          modelCount: list.length
        }
      }
    }
  }

  log?.warn("no API contract answered; keeping the configured defaults")
  return null
}
