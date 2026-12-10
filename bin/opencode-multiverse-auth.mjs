#!/usr/bin/env node
import { stdin } from "node:process"
import { runDoctor, formatReport } from "../src/doctor.mjs"
import { runInspection } from "./inspect-controls.mjs"
import { BrowserRuntime } from "../src/browser/runtime.mjs"
import { optionsForSite } from "../src/browser/config.mjs"
import { rememberConnection } from "../src/browser/harness.mjs"
import { removeProfile } from "../src/browser/profiles.mjs"

const [command, siteId, ...rest] = process.argv.slice(2)
if (command === "doctor") {
  const report = await runDoctor()
  console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report))
  process.exitCode = report.ok ? 0 : 1
} else if (command === "connect" && siteId && stdin.isTTY && (rest.length === 0 || rest.length === 1 && rest[0] === "--cookies")) {
  let runtime, connectedProfile, saved = false
  try {
    runtime = new BrowserRuntime(siteId, optionsForSite(siteId))
    const flow = await runtime.authorize(rest[0] === "--cookies" ? "cookies" : "browser")
    console.log(flow.instructions)
    console.log(`Open this short-lived local confirmation page: ${flow.url}`)
    const result = await flow.callback()
    connectedProfile = result.access
    await rememberConnection(siteId, result.access)
    saved = true
    console.log("Local harness connection saved. Close other hosts using this profile before starting the MCP bridge. No upstream credential was saved in configuration.")
  } catch {
    console.error("BROWSER_CONNECT_FAILED: check the local browser, website access and reviewed mapping. No raw error or credential is shown.")
    process.exitCode = 1
  } finally {
    await runtime?.dispose()
    if (connectedProfile && !saved) await removeProfile(siteId, connectedProfile).catch(() => {})
  }
} else if (command === "inspect" && siteId && stdin.isTTY) {
  await runInspection(siteId)
} else if (command === "forget" && siteId && rest[0] && rest[1] === "--confirm") {
  try {
    await removeProfile(siteId, rest[0])
    console.log("Browser profile deleted. Also remove the connection from Magpie/OpenCode. This does not revoke the website's server-side session.")
  } catch {
    console.error("PROFILE_DELETE_FAILED: verify site/profile ID and close the browser first.")
    process.exitCode = 1
  }
} else {
  console.log("Browser-only plugin (seven sites)\n\nCommands:\n  doctor [--json]\n  connect <site-id> [--cookies]  (local graphical desktop and interactive terminal)\n  inspect <site-id>  (local graphical desktop and interactive terminal)\n  forget <site-id> <profile-uuid> --confirm\n\nSee README.md and docs/BROWSER-MAPPING.md. No API-key or cookie-paste commands.")
  process.exitCode = command && !["help", "--help", "-h"].includes(command) ? 1 : 0
}
