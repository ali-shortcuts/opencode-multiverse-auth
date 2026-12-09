import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { siteById } from "./sites.mjs"

export function configFile() {
  return join(process.env.MULTIVERSE_CONFIG_DIR || join(homedir(), ".config", "opencode-multiverse-auth"), "browser.json")
}
export function readBrowserConfig() {
  let text
  try { text = readFileSync(configFile(), "utf8") }
  catch (error) { if (error.code === "ENOENT") return { sites: {} }; throw new Error("BROWSER_CONFIG_UNREADABLE") }
  if (text.length > 128_000) throw new Error("BROWSER_CONFIG_TOO_LARGE")
  let config
  try { config = JSON.parse(text) } catch { throw new Error("BROWSER_CONFIG_INVALID_JSON") }
  if (!config || typeof config !== "object" || Array.isArray(config) || Object.keys(config).some((key) => key !== "sites")) throw new Error("BROWSER_CONFIG_INVALID: only 'sites' is supported")
  if (!config.sites || typeof config.sites !== "object" || Array.isArray(config.sites)) throw new Error("BROWSER_CONFIG_INVALID_SITES")
  for (const id of Object.keys(config.sites)) siteById(id)
  return config
}
export function optionsForSite(siteId, overrides = {}) {
  siteById(siteId)
  const sites = readBrowserConfig().sites
  const saved = Object.hasOwn(sites, siteId) ? sites[siteId] : {}
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("BROWSER_CONFIG_INVALID_SITE")
  return { ...saved, ...overrides, selectors: { ...saved.selectors, ...overrides.selectors } }
}
