import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const MAX_BYTES = 2 * 1024 * 1024
const MAX_MODELS = 2000
const MAX_AGE = 7 * 24 * 60 * 60 * 1000

export function catalogueCachePath(env = process.env) {
  const root = env.XDG_CACHE_HOME || join(env.HOME || tmpdir(), ".cache")
  return join(root, "opencode-multiverse-auth", "catalogues.json")
}

export function catalogueCacheKey(provider, baseURL, identityHash) {
  return createHash("sha256").update(`${provider}\0${baseURL}\0${identityHash}`).digest("hex")
}

function safeModels(models) {
  return Object.fromEntries(Object.entries(models || {}).slice(0, MAX_MODELS).map(([id, model]) => [id, {
    id: model.id || id,
    name: model.name || id,
    source: "cache",
    verifiedAt: Number(model.verifiedAt) || Date.now(),
    executable: model.executable !== false,
    capabilities: model.capabilities || { text: true, image: Boolean(model.attachment), tools: Boolean(model.tool_call), reasoning: Boolean(model.reasoning) },
    limit: model.limit || { context: 128000, output: 8192 },
    tool_call: Boolean(model.tool_call), reasoning: Boolean(model.reasoning), attachment: Boolean(model.attachment)
  }]))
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
  if (!entry || !Array.isArray(entry.models) || now - Number(entry.verifiedAt) > MAX_AGE) return null
  return { models: safeModels(Object.fromEntries(entry.models.map((m) => [m.id, m]))), verifiedAt: Number(entry.verifiedAt) }
}

export function saveCatalogue(key, models, { path = catalogueCachePath(), now = Date.now() } = {}) {
  try {
    const current = readAll(path)
    current[key] = { verifiedAt: now, models: Object.values(safeModels(models)) }
    for (const [name, entry] of Object.entries(current)) {
      if (!entry || now - Number(entry.verifiedAt) > MAX_AGE) delete current[name]
    }
    const json = JSON.stringify(current)
    if (Buffer.byteLength(json) > MAX_BYTES) return false
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })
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
