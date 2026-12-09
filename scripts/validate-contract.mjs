#!/usr/bin/env node

import { readFileSync, statSync } from "node:fs"

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/
const MAX_BYTES = 2 * 1024 * 1024
const MAX_MODELS = 2000

function fail(message, extra = {}) {
  console.log(JSON.stringify({ schema: "invalid", valid: false, error: message, ...extra }))
  process.exitCode = 1
}

const [bodyPath, statusText = "0", contentType = ""] = process.argv.slice(2)
if (!bodyPath) fail("missing response body")
else {
  let raw
  try {
    const size = statSync(bodyPath).size
    if (size > MAX_BYTES) fail("response too large", { bytes: size })
    else raw = readFileSync(bodyPath, "utf8")
  } catch {
    fail("response body unavailable")
  }

  if (raw !== undefined) {
    const status = Number(statusText)
    const trimmed = raw.trimStart()
    if (trimmed.startsWith("<") || /<html[\s>]|cloudflare|captcha|just a moment/i.test(trimmed.slice(0, 4096))) {
      fail("html challenge", { status, contentType, bytes: Buffer.byteLength(raw) })
    } else if (status !== 200) {
      fail("unexpected HTTP status", { status, contentType, bytes: Buffer.byteLength(raw) })
    } else {
      let payload
      try { payload = JSON.parse(raw) } catch { fail("invalid JSON", { status, contentType, bytes: Buffer.byteLength(raw) }) }
      if (payload !== undefined) {
        const list = Array.isArray(payload) ? payload :
          Array.isArray(payload?.data) ? payload.data :
          Array.isArray(payload?.models) ? payload.models :
          Array.isArray(payload?.results) ? payload.results : null
        if (!list) fail("missing model container", { status, contentType, bytes: Buffer.byteLength(raw) })
        else if (list.length === 0) fail("empty model list", { status, contentType, bytes: Buffer.byteLength(raw), validModels: 0 })
        else if (list.length > MAX_MODELS) fail("too many models", { status, contentType, bytes: Buffer.byteLength(raw), validModels: 0 })
        else {
          const seen = new Set()
          const models = []
          let invalid = 0
          let duplicate = 0
          for (const model of list) {
            const id = typeof model === "string" ? model : model?.id ?? model?.model ?? model?.slug
            if (!MODEL_ID.test(String(id || ""))) { invalid++; continue }
            if (seen.has(id)) { duplicate++; continue }
            seen.add(id)
            models.push({
              id,
              name: typeof model === "object" && typeof model.name === "string" ? model.name.slice(0, 256) : id,
              ...(typeof model === "object" && Array.isArray(model.supported_parameters)
                ? { supported_parameters: model.supported_parameters.filter((x) => typeof x === "string").slice(0, 64) }
                : {})
            })
          }
          const valid = models.length > 0 && invalid === 0 && duplicate === 0
          console.log(JSON.stringify({ schema: valid ? "valid" : "invalid-models", valid, status, contentType, bytes: Buffer.byteLength(raw), validModels: models.length, invalid, duplicate, models }))
          if (!valid) process.exitCode = 1
        }
      }
    }
  }
}
