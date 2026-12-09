import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { validModelId } from "./models.mjs"

const MAX_BYTES = 2 * 1024 * 1024
const MAX_MODELS = 2000
const MAX_AGE = 7 * 24 * 60 * 60 * 1000
const MAX_CONTEXT = 2_000_000
const MAX_OUTPUT = 1_000_000

export function catalogueCachePath(env = process.env) {
  const root = env.XDG_CACHE_HOME || join(env.HOME || tmpdir(), ".cache")
  return join(root, "opencode-multiverse-auth", "catalogues.json")
}

export function catalogueCacheKey(provider, baseURL, identityHash) {
  return createHash("sha256").update(`${provider}\0${baseURL}\0${identityHash}`).digest("hex")
}

function safeModels(models) {
  const out = {}
  for (const [key, model] of Object.entries(models || {})) {
    if (Object.keys(out).length >= MAX_MODELS || !model || typeof model !== "object") continue
    if (!validModelId(key) || model.id !== key || !validModelId(model.id)) continue
    const verifiedAt = Number(model.verifiedAt)
    if (!Number.isFinite(verifiedAt) || verifiedAt <= 0) continue
    const context = Number(model.limit?.context)
    const output = Number(model.limit?.output)
    if (!Number.isFinite(context) || context <= 0 || context > MAX_CONTEXT) continue
    if (!Number.isFinite(output) || output <= 0 || output > MAX_OUTPUT) continue
    const capabilities = model.capabilities
    if (!capabilities || typeof capabilities !== "object" ||
      !["text", "image", "tools", "reasoning"].every((name) => typeof capabilities[name] === "boolean")) continue
    if (!["tool_call", "reasoning", "attachment", "executable"].every((name) => typeof model[name] === "boolean")) continue
    out[key] = {
      id: key,
      name: typeof model.name === "string" && model.name ? model.name : key,
      source: "cache",
      verifiedAt,
      executable: model.executable,
      capabilities: { ...capabilities },
      limit: { context, output },
      tool_call: model.tool_call,
      reasoning: model.reasoning,
      attachment: model.attachment
    }
  }
  return out
}

function readAll(path) {
  try {
    if (!existsSync(path)) return {}
    const raw = readFileSync(path, "utf8")
    if (Buffer.byteLength(raw) > MAX_BYTES) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

export function loadCatalogue(key, { path = catalogueCachePath(), now = Date.now() } = {}) {
  const entry = readAll(path)[key]
  const verifiedAt = Number(entry?.verifiedAt)
  if (!entry || !Array.isArray(entry.models) || !Number.isFinite(verifiedAt) || verifiedAt <= 0 ||
    now < verifiedAt || now - verifiedAt > MAX_AGE) return null
  const models = safeModels(Object.fromEntries(entry.models.map((m) => [m?.id, m])))
  return Object.keys(models).length ? { models, verifiedAt } : null
}

export function saveCatalogue(key, models, { path = catalogueCachePath(), now = Date.now() } = {}) {
  try {
    if (!Number.isFinite(now) || now <= 0) return false
    const safe = safeModels(models)
    if (!Object.keys(safe).length) return false
    const current = readAll(path)
    current[key] = { verifiedAt: now, models: Object.values(safe).map((model) => ({ ...model, verifiedAt: now })) }
    for (const [name, entry] of Object.entries(current)) {
      if (!entry || now - Number(entry.verifiedAt) > MAX_AGE) delete current[name]
    }
    const json = JSON.stringify(current)
    if (Buffer.byteLength(json) > MAX_BYTES) return false
    const directory = join(path, "..")
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
    writeFileSync(temp, json, { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, path)
    chmodSync(path, 0o600)
    return true
  } catch {
    return false
  }
}

export function clearCatalogueCache(path = catalogueCachePath()) {
  try { unlinkSync(path) } catch {}
}
