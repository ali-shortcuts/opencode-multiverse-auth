import { access } from "node:fs/promises"
import { constants } from "node:fs"
import { SITES, selectorMap, requireChatMapping, manualGoogleStatus } from "./browser/sites.mjs"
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
    const options = Object.hasOwn(config.sites, site.id) ? config.sites[site.id] : {}
    try { validateOptions(options); optionsValid = true } catch {}
    if (optionsValid) try { requireChatMapping(selectorMap(site, options.selectors)); mappingReady = true } catch {}
    let executableFound = null
    if (optionsValid && options.executablePath) {
      try { await access(options.executablePath, constants.X_OK); executableFound = true } catch { executableFound = false }
    }
    sites.push({ id: site.id, url: site.url, authModes: ["browser-or-guest", "manual-google-on-website"], manualGoogleStatus: manualGoogleStatus(site.id), guestEligible: site.anonymous, maxConversations: optionsValid ? options.maxConversations ?? 8 : 8, conversationIdleMs: optionsValid ? options.conversationIdleMs ?? 1200000 : 1200000, optionsValid, mappingReady, executableFound, liveChatVerified: false })
    checks.push({ id: site.id, ok: optionsValid && mappingReady && executableFound !== false,
      detail: !optionsValid ? "Invalid site options; check browser.json locally. No raw option value is shown." : mappingReady ? "Mapping present, not live-verified. Browser/site access must be checked locally." : "BROWSER_MAPPING_REQUIRED: follow docs/BROWSER-MAPPING.md" })
  }
  return { ok: checks.every((check) => check.ok), version: buildInfo().version, transport: "browser-ui-only", sites, checks }
}
export function formatReport(report) {
  return [`Browser-only doctor: ${report.ok ? "configuration ready (not a live test)" : "setup required"}`,
    ...report.checks.map((check) => `${check.ok ? "OK" : "FAIL"} ${check.id}${check.detail ? `: ${check.detail}` : ""}`)].join("\n")
}
