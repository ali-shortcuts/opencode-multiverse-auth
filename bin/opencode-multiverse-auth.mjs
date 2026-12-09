#!/usr/bin/env node
import { createInterface } from "node:readline/promises"
import { stdin, stdout } from "node:process"
import { runDoctor, formatReport } from "../src/doctor.mjs"
import { BrowserRuntime } from "../src/browser/runtime.mjs"
import { optionsForSite } from "../src/browser/config.mjs"
import { siteById } from "../src/browser/sites.mjs"
import { newProfileId, removeProfile } from "../src/browser/profiles.mjs"

const [command, siteId, ...rest] = process.argv.slice(2)
if (command === "doctor") {
  const report = await runDoctor()
  console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report))
  process.exitCode = report.ok ? 0 : 1
} else if (command === "inspect" && siteId && stdin.isTTY) {
  // No network interception, storage export, tracing, HAR or screenshots.
  const runtime = new BrowserRuntime(siteId, optionsForSite(siteId))
  const profile = newProfileId()
  const terminal = createInterface({ input: stdin, output: stdout })
  try {
    const context = await runtime.context(profile)
    const page = context.pages()[0] || await context.newPage()
    await page.goto(siteById(siteId).url, { waitUntil: "domcontentloaded", timeout: 45_000 })
    console.log("Temporary mapping browser. Use Google on the website if offered, or continue as guest. Open the model picker if inspecting it. Do not enter real chat messages. Browser DevTools can inspect selectors. This profile is deleted on exit.")
    await terminal.question("Press Enter to print control metadata (no field values, chat text or cookies): ")
    console.log(JSON.stringify(await page.locator("textarea, [contenteditable=true], button, select, [role=option]").evaluateAll((nodes) => nodes.slice(0, 500).map((node) => ({
      tag: node.tagName.toLowerCase(), id: node.id || undefined,
      role: node.getAttribute("role") || undefined,
      // No innerText, title, value or arbitrary data attributes: those may contain private data.
      classes: [...node.classList].slice(0, 8),
      visible: !!(node.getClientRects().length)
    }))), null, 2))
    await terminal.question("Press Enter to close and delete the temporary profile: ")
  } catch {
    console.error("BROWSER_INSPECTION_FAILED: check local desktop, browser installation and site access. No credential output was produced.")
    process.exitCode = 1
  } finally {
    terminal.close()
    await runtime.dispose()
    await removeProfile(siteId, profile).catch(() => {})
  }
} else if (command === "forget" && siteId && rest[0] && rest[1] === "--confirm") {
  try {
    await removeProfile(siteId, rest[0])
    console.log("Browser profile deleted. Also remove the connection from Magpie/OpenCode. This does not revoke the website's server-side session.")
  } catch {
    console.error("PROFILE_DELETE_FAILED: verify site/profile ID and close the browser first.")
    process.exitCode = 1
  }
} else {
  console.log("Browser-only plugin (seven sites)\n\nCommands:\n  doctor [--json]\n  inspect <site-id>  (local graphical desktop and interactive terminal)\n  forget <site-id> <profile-uuid> --confirm\n\nSee README.md and docs/BROWSER-MAPPING.fa.md. No API-key or cookie-paste commands.")
  process.exitCode = command ? 1 : 0
}
