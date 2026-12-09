import { access } from "node:fs/promises"
import { constants } from "node:fs"
import { SITES, selectorMap, requireChatMapping } from "./browser/sites.mjs"
import { readBrowserConfig } from "./browser/config.mjs"
import { validateOptions } from "./browser/runtime.mjs"
import { buildInfo } from "./core/version.mjs"

// Offline diagnostics: never reads a profile, sends credentials, or calls an API.
export async function runDoctor() {
  const checks = []
  let config
  try { config = readBrowserConfig(); checks.push({ id: "config", ok: true }) }
  catch { return { ok: false, checks: [{ id: "config", ok: false, detail: "Invalid browser.json; see mapping guide" }] } }
  checks.push({ id: "node", ok: Number(process.versions.node.split(".")[0]) >= 20 })
  const sites = []
  for (const site of SITES) {
    let mappingReady = false, optionsValid = false
    const options = config.sites[site.id] || {}
    try { validateOptions(options); optionsValid = true } catch {}
    try { requireChatMapping(selectorMap(site, options.selectors)); mappingReady = true } catch {}
    let executableFound = null
    if (options.executablePath) {
      try { await access(options.executablePath, constants.X_OK); executableFound = true } catch { executableFound = false }
    }
    sites.push({ id: site.id, url: site.url, authModes: ["browser-or-guest", "cookie-import-to-browser"], guestEligible: site.anonymous, maxConversations: options.maxConversations ?? 8, conversationIdleMs: options.conversationIdleMs ?? 1200000, optionsValid, mappingReady, executableFound, liveChatVerified: false })
    checks.push({ id: site.id, ok: optionsValid && mappingReady && executableFound !== false,
      detail: mappingReady ? "Mapping present, not live-verified. Browser/site access must be checked locally." : "BROWSER_MAPPING_REQUIRED: follow docs/BROWSER-MAPPING.fa.md" })
  }
  return { ok: checks.every((check) => check.ok), version: buildInfo().version, transport: "browser-ui-only", sites, checks }
}
export function formatReport(report) {
  return [`Browser-only doctor: ${report.ok ? "configuration ready (not a live test)" : "setup required"}`,
    ...report.checks.map((check) => `${check.ok ? "OK" : "FAIL"} ${check.id}${check.detail ? `: ${check.detail}` : ""}`)].join("\n")
}
