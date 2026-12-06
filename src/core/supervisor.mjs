// src/core/supervisor.mjs
//
// One button on the usage card that answers the question the user
// actually has: "why is this provider not working?"

import { safeErrorMessage } from "./errors.mjs"

export async function diagnose({ cfg, token, transport, log }) {
  const checks = []
  const started = Date.now()

  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  // 1. is the base URL shaped like an API
  add(
    "base URL ends in a version segment",
    /\/v\d+(\/|$)/.test(cfg.apiBase),
    cfg.apiBase
  )

  // 2. does the host resolve and answer at all
  try {
    const response = await transport(`${cfg.apiBase}${cfg.modelsPath}`, { method: "GET" })
    add("models endpoint answered", true, `HTTP ${response.status}`)

    const type = response.headers.get("content-type") || ""
    add("answer is JSON", type.includes("json"), type || "no content-type")

    if (response.ok && type.includes("json")) {
      const body = await response.json().catch(() => null)
      const list = body?.data || body?.models || (Array.isArray(body) ? body : [])
      add("model list is not empty", Array.isArray(list) && list.length > 0,
        `${Array.isArray(list) ? list.length : 0} models`)
    } else if (response.status === 401 || response.status === 403) {
      add("the key was accepted", false, "the vendor refused this key")
    }
  } catch (error) {
    add("models endpoint answered", false, safeErrorMessage(error?.message || "no answer"))
  }

  // 3. usage, optional but it drives smart routing
  if (cfg.usagePath) {
    try {
      const response = await transport(`${cfg.apiBase}${cfg.usagePath}`, { method: "GET" })
      add("usage endpoint answered", response.ok || response.status === 404,
        `HTTP ${response.status}`)
    } catch (error) {
      add("usage endpoint answered", false, safeErrorMessage(error?.message || "no answer"))
    }
  }

  const failed = checks.filter((c) => !c.ok)
  const summary = failed.length === 0
    ? `All ${checks.length} checks passed in ${Date.now() - started} ms`
    : `${failed.length} of ${checks.length} checks failed: ${failed.map((c) => c.name).join(", ")}`

  log?.debug(summary)
  return { ok: failed.length === 0, message: summary, checks }
}
