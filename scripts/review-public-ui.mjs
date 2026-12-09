// Opt-in, read-only public UI research in a clean CI browser. NOT acceptance.
// Never loads a user's profile, signs in, types, clicks, or submits messages.
import { chromium } from "playwright-core"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { SITES, isSitePage } from "../src/browser/sites.mjs"
import { assertReady, discoverModels } from "../src/browser/ui.mjs"

// Only used with fresh anonymous contexts, never a local account/profile.
export function publicControlMetadata(nodes) {
  const clean = (value) => typeof value === "string" ? value.replace(/\s+/g, " ").trim()
    .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|[a-f0-9]{8}-[a-f0-9-]{27,}|[a-f0-9]{32,}/gi, "[redacted]").slice(0, 160) : null
  return nodes.slice(0, 240).map((node) => {
    const attributes = {}
    for (const name of ["role", "aria-label", "aria-haspopup", "aria-expanded", "aria-disabled", "aria-checked", "type", "data-testid", "data-test", "name"]) {
      const value = clean(node.getAttribute(name))
      if (value) attributes[name] = value
    }
    const id = node.id || ""
    if (/^[a-zA-Z_][a-zA-Z0-9_-]{0,70}$/.test(id) && !/[a-f0-9]{24,}|\d{8,}/i.test(id)) attributes.id = id
    const style = node.ownerDocument.defaultView.getComputedStyle(node)
    const tag = node.tagName.toLowerCase()
    return { tag, attributes,
      // No text from textareas, inputs, contenteditable, or page/chat containers.
      text: ["button", "a", "label", "option"].includes(tag) && (node.textContent || "").length <= 200 ? clean(node.textContent) : null,
      visible: !!node.getClientRects().length && !["hidden", "collapse"].includes(style.visibility),
      disabled: node.matches(":disabled") || node.getAttribute("aria-disabled") === "true" }
  })
}
export async function reviewPublicUI() {
  if (process.env.CI !== "true" || process.env.MULTIVERSE_PUBLIC_UI_REVIEW !== "yes") throw new Error("PUBLIC_UI_REVIEW_OPT_IN_REQUIRED")
  const report = { format: "multiverse-public-ui-review-v1", timestamp: new Date().toISOString(),
    scope: "clean anonymous public pages only; no login/click/typing/chat; not acceptance", sites: [] }
  let browser
  try {
    // CI-only disposable browser, same sandbox setting as the fixture suite.
    // Ubuntu hosted runners may deny Chromium user namespaces. This is not a
    // production sign-in browser: no account/profile can be supplied here.
    browser = await chromium.launch({ headless: false, chromiumSandbox: false })
    for (const site of SITES) {
      const row = { id: site.id, liveChatVerified: false }
      const context = await browser.newContext({ acceptDownloads: false })
      try {
        const page = await context.newPage()
        const response = await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 35_000 })
        row.httpStatus = response?.status() ?? null
        await delay(2500)
        row.sameOrigin = isSitePage(site, page.url())
        if (!row.sameOrigin) row.status = "redirected-origin-requires-review"
        else if (row.httpStatus >= 400) row.status = "http-access-denied-or-error"
        else {
          const challenge = await page.locator("body").evaluate((body) => /verify you are human|just a moment|checking your browser|security verification|captcha/i.test((body.innerText || "").slice(0, 8000)))
          if (challenge) row.status = "possible-challenge-stop"
          else {
            row.status = "public-dom-collected-not-chat-verified"
            row.controls = await page.locator('button, a, textarea, input, select, label, option, [role="menuitemradio"], [role="option"]').evaluateAll(publicControlMetadata)
            // Only the existing reviewed native select is read. No picker clicks.
            if (site.id === "g4f" && site.selectors.modelSelect) {
              try {
                await assertReady(page, site, site.selectors)
                const models = await discoverModels(page, site, site.selectors)
                row.currentMappedCatalogue = [...models.values()].map(({ id, name }) => ({ id, name }))
              } catch (error) { row.mappedReadiness = String(error.message).match(/^BROWSER_[A-Z_]+/)?.[0] || "MAPPED_UI_NOT_READY" }
            }
          }
        }
      } catch (error) {
        row.status = "navigation-or-inspection-failed"
        row.error = String(error.message).match(/net::[A-Z_]+/)?.[0] || (error.name === "TimeoutError" ? "TIMEOUT" : "BROWSER_REVIEW_FAILED")
      } finally { await context.close() }
      report.sites.push(row)
      console.log(`${site.id}: ${row.status}${row.error ? ` (${row.error})` : ""}; liveChatVerified=false`)
      // Duplicate a bounded clean-public-page summary in check annotations so
      // evidence remains accessible when artifact-storage hosts are unavailable.
      const notice = { ...row, controls: row.controls?.slice(0, 90), currentMappedCatalogue: row.currentMappedCatalogue?.slice(0, 20) }
      while (Buffer.byteLength(JSON.stringify(notice)) > 40000 && notice.controls?.length) notice.controls.pop()
      notice.noticeTruncated = (notice.controls?.length ?? 0) < (row.controls?.length ?? 0)
      const message = JSON.stringify(notice).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
      console.log(`::notice title=Public UI ${site.id} (not acceptance)::${message}`)
    }
  } catch (error) {
    const message = String(error.message)
    report.startupStatus = /No usable sandbox|Failed to move to new namespace|sandbox_host/i.test(message) ? "BROWSER_SANDBOX_UNAVAILABLE" : /XServer|DISPLAY|X server/i.test(message) ? "BROWSER_DISPLAY_UNAVAILABLE" : /Executable doesn't exist/i.test(message) ? "BROWSER_EXECUTABLE_MISSING" : "BROWSER_REVIEW_STARTUP_FAILED"
    console.log(`::notice title=Public UI startup::${report.startupStatus}`)
    process.exitCode = 1
  } finally { await browser?.close() }
  const directory = resolve("test-results/public-ui")
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(directory, "report.json"), JSON.stringify(report, null, 2) + "\n")
  console.log("Review artifact only. A successful job does NOT mean any integration works.")
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await reviewPublicUI()
