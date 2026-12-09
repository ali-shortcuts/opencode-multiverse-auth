#!/usr/bin/env node
import { stdin } from "node:process"
import { runDoctor, formatReport } from "../src/doctor.mjs"
import { runInspection } from "./inspect-controls.mjs"
import { removeProfile } from "../src/browser/profiles.mjs"

const [command, siteId, ...rest] = process.argv.slice(2)
if (command === "doctor") {
  const report = await runDoctor()
  console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report))
  process.exitCode = report.ok ? 0 : 1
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
  console.log("Browser-only plugin (seven sites)\n\nCommands:\n  doctor [--json]\n  inspect <site-id>  (local graphical desktop and interactive terminal)\n  forget <site-id> <profile-uuid> --confirm\n\nSee README.md and docs/BROWSER-MAPPING.fa.md. No API-key or cookie-paste commands.")
  process.exitCode = command ? 1 : 0
}
