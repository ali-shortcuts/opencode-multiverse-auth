// Focused, independently opted-in UI model-selection/response diagnosis.
// One NEW PING scenario on the observed enabled Mistral menu choice. This is
// not a replay/fallback of the previous default-model OK/READY conversations.
// No retries, account/session rotation, stealth, forced clicks or HTTP replay.
import { chromium } from "playwright-core"
import { setTimeout as delay } from "node:timers/promises"
import { mkdir, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { siteById, isSitePage } from "../src/browser/sites.mjs"
import { discoverUIModels, selectModel, uniqueVisible, clickUIControl, hasActiveGeneration } from "../src/browser/ui.mjs"
import { DUCKAI_UI } from "./review-duckai-ui.mjs"
import { observeBrowserNetwork } from "./browser-network-summary.mjs"
import { messageStructure } from "./review-live-flow.mjs"

// This exact radio value was observed enabled in the earlier clean UI review.
export const DUCK_DIAGNOSTIC_CHOICE = "model-picker-row-mistral-small-2603"
export const DUCK_DIAGNOSTIC_PROMPT = "For this independent Mistral UI selection test, reply with exactly PING."
export function summarizeDuckNotices(nodes) {
  const visible = (node) => !!node.getClientRects().length && getComputedStyle(node).visibility !== "hidden"
  return nodes.filter(visible).slice(0, 100).map((node) => {
    const text = (node.innerText || "").trim()
    return { tag: node.tagName.toLowerCase(), role: node.getAttribute("role"), characters: text.length,
      // Diagnostic hints only, not selectors or permission to bypass a gate.
      challengeHint: /verify you are human|checking your browser|security verification|captcha/i.test(text),
      limitHint: /rate limit|usage limit|reached.{0,30}limit|try again later|too many requests/i.test(text),
      consentHint: /agree|consent|accept.{0,20}terms/i.test(text),
      errorHint: /something went wrong|unable to|could not|couldn't|error/i.test(text) }
  })
}
async function sample(page, report) {
  report.activeGeneration = await hasActiveGeneration(page, DUCKAI_UI.busy)
  report.sawBusy ||= report.activeGeneration
  report.notices = await page.locator('[role="alert"], [role="dialog"], dialog, [aria-live]').evaluateAll(summarizeDuckNotices)
  report.structure = (await page.locator('main [data-testid], main [data-message-author-role], main [data-role], main article, main p').evaluateAll(messageStructure, "PING"))
    .filter((row) => row.exactExpected || /message|assistant|response|error/i.test(JSON.stringify(row.attributes))).slice(0, 12)
}
export async function inspectDuckDiagnostic(page, report = { id: "duckai", liveChatVerified: false, dispatchCount: 0 }, networkSnapshot = () => ({ groups: [] })) {
  const site = siteById("duckai")
  if (!isSitePage(site, page.url())) throw new Error("BROWSER_LOGIN_REQUIRED")
  report.stage = "read-catalogue"
  const input = await uniqueVisible(page, DUCKAI_UI.composer)
  if (!await input.isEditable() || await input.inputValue() || await hasActiveGeneration(page, DUCKAI_UI.busy) || await page.locator('[data-testid="user-message"]').count()) throw new Error("BROWSER_RESEARCH_NOT_EMPTY_IDLE")
  const models = await discoverUIModels(page, site, DUCKAI_UI)
  const selected = [...models.values()].filter((model) => model.value === DUCK_DIAGNOSTIC_CHOICE)
  if (selected.length !== 1) throw new Error("BROWSER_REVIEWED_MODEL_UNAVAILABLE")
  report.stage = "explicit-reviewed-model-selection"
  await selectModel(page, DUCKAI_UI, selected[0])
  await delay(500)
  // Prove selection from the live checked radio, not merely from a click.
  await clickUIControl(await uniqueVisible(page, DUCKAI_UI.modelTrigger))
  const checked = page.locator(`${DUCKAI_UI.modelOptions}[aria-checked="true"]`).filter({ visible: true })
  try {
    await checked.first().waitFor({ state: "visible", timeout: 5000 })
    if (await checked.count() !== 1 || await checked.getAttribute("data-testid") !== DUCK_DIAGNOSTIC_CHOICE) throw new Error("BROWSER_MODEL_SELECTION_NOT_CONFIRMED")
    report.selectedUiLabel = selected[0].name
    report.selectionConfirmed = true
  } finally {
    await page.keyboard.press("Escape")
    await page.locator(DUCKAI_UI.modelOptions).filter({ visible: true }).first().waitFor({ state: "hidden", timeout: 5000 })
  }
  await sample(page, report)
  if (report.notices.some((row) => row.challengeHint || row.limitHint || row.consentHint || row.errorHint) || report.activeGeneration || await input.inputValue()) throw new Error("BROWSER_RESEARCH_GATE_STOP")
  report.stage = "one-new-ping-turn"
  await clickUIControl(input, { timeoutMs: 2000, trial: true })
  await input.fill(DUCK_DIAGNOSTIC_PROMPT)
  const send = await uniqueVisible(page, DUCKAI_UI.send)
  const enabledAt = Date.now() + 2000
  while (!await send.isEnabled() && Date.now() < enabledAt) await delay(50)
  if (!await send.isEnabled() || !isSitePage(site, page.url())) throw new Error("BROWSER_SEND_DISABLED")
  report.dispatchCount++
  await clickUIControl(send)
  const deadline = Date.now() + 120000
  do {
    if (!isSitePage(site, page.url())) throw new Error("BROWSER_LOGIN_REQUIRED")
    await sample(page, report)
    if (networkSnapshot().groups.some((group) => ["xhr", "fetch", "eventsource"].includes(group.type) && (group.statuses[429] || group.statuses[403]))) {
      report.stage = "browser-access-status-stop-no-retry"; return report
    }
    if (report.notices.some((row) => row.challengeHint || row.limitHint || row.errorHint)) { report.stage = "visible-notice-stop-no-retry"; return report }
    if (!report.activeGeneration && report.structure.some((row) => row.exactExpected)) {
      report.stage = "expected-text-observed-not-runtime-acceptance"; report.exactReplyObserved = true; return report
    }
    await delay(500)
  } while (Date.now() < deadline)
  report.stage = "no-confirmed-reply-no-retry"
  return report
}
export async function reviewDuckDiagnostic() {
  if (process.env.CI !== "true" || process.env.MULTIVERSE_DUCK_DIAGNOSTIC !== "yes") throw new Error("DUCK_DIAGNOSTIC_OPT_IN_REQUIRED")
  const browser = await chromium.launch({ headless: false, chromiumSandbox: false })
  const context = await browser.newContext({ acceptDownloads: false })
  const page = await context.newPage()
  const site = siteById("duckai")
  const observer = observeBrowserNetwork(page, new URL(site.url).origin)
  const report = { id: "duckai", liveChatVerified: false, dispatchCount: 0, stage: "public-access", timestamp: new Date().toISOString() }
  try {
    const response = await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 35000 })
    report.httpStatus = response?.status()
    if (!report.httpStatus || report.httpStatus >= 400) throw new Error("BROWSER_PUBLIC_ACCESS_STOP")
    await delay(2000)
    const challenge = await page.locator("body").evaluate((body) => /verify you are human|checking your browser|security verification|captcha/i.test((body.innerText || "").slice(0, 8000)))
    if (challenge) throw new Error("BROWSER_CHALLENGE_STOP")
    await inspectDuckDiagnostic(page, report, observer.summary)
  } catch (error) {
    report.error = String(error.message).match(/^BROWSER_[A-Z_]+|net::[A-Z_]+/)?.[0] || (error.name === "TimeoutError" ? "BROWSER_UI_TIMEOUT" : "DUCK_DIAGNOSTIC_FAILED")
  } finally {
    report.network = observer.summary(); observer.dispose()
    await context.close(); await browser.close()
  }
  await mkdir("test-results/duckai-diagnostic", { recursive: true })
  await writeFile("test-results/duckai-diagnostic/report.json", JSON.stringify(report, null, 2) + "\n")
  const notice = { ...report, structure: report.structure?.slice(0, 2) }
  while (Buffer.byteLength(JSON.stringify(notice)) > 3400 && notice.structure?.length) notice.structure.pop()
  while (Buffer.byteLength(JSON.stringify(notice)) > 3400 && notice.network.groups.length) notice.network.groups.pop()
  console.log(`::notice title=Duck.ai focused diagnostic not runtime acceptance::${JSON.stringify(notice).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await reviewDuckDiagnostic()
