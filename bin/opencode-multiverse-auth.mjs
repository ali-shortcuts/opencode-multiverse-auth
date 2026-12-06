#!/usr/bin/env node
// bin/opencode-multiverse-auth.mjs — the `npx opencode-multiverse-auth` CLI.
//
// Usage:
//   npx opencode-multiverse-auth doctor [--json] [--vault] [--verbose] [--auth]
//
// doctor is a safe pre-flight check. It never prints, reads or rotates a
// credential, and it never sends one: --auth only probes whether the auth
// endpoint demands a credential. Exit 0 when every check passes, 1 when
// any check fails.

import { runDoctor, formatReport, maskPath } from "../src/doctor.mjs"
import { defaultVaultPath } from "../src/core/vault.mjs"
import { statSync, existsSync } from "node:fs"

const args = process.argv.slice(2)
const command = args.find((a) => !a.startsWith("-"))
const flags = new Set(args.filter((a) => a.startsWith("-")))
const json = flags.has("--json")
const verbose = flags.has("--verbose")
const vaultOnly = flags.has("--vault")
const auth = flags.has("--auth")

if (command !== "doctor") {
  console.log(
    [
      "opencode-multiverse-auth — a magpie / OpenCode provider plugin for Infinall and arena.ai",
      "",
      "Usage:",
      "  npx opencode-multiverse-auth doctor [--json] [--vault] [--verbose] [--auth]",
      "",
      "  doctor   safe pre-flight check: versions, entry points, vault,",
      "           DNS/TLS reachability, parsers and fallback models.",
      "  --json   machine-readable report instead of human-readable lines.",
      "  --vault  show the rotated-token vault path and its permissions.",
      "  --verbose  show full paths (otherwise your home directory is masked).",
      "  --auth   also probe whether the auth endpoint demands a credential",
      "           (no credential is ever sent)."
    ].join("\n")
  )
  process.exit(command ? 1 : 0)
}

const report = await runDoctor({ verbose, auth })

if (vaultOnly) {
  const path = defaultVaultPath()
  const shown = maskPath(path, { verbose })
  const exists = existsSync(path)
  let detail = `${shown} — ${exists ? "exists" : "not created yet"}`
  if (exists) {
    try {
      const mode = statSync(path).mode & 0o777
      detail += `, mode ${mode.toString(8)}${process.platform === "win32" || mode === 0o600 ? " (safe)" : " (expected 600 on Unix)"}`
    } catch {}
  }
  if (json) {
    console.log(JSON.stringify({ ok: report.ok, vault: { path: shown, exists, detail } }, null, 2))
  } else {
    console.log(`vault: ${detail}`)
  }
  process.exit(report.ok ? 0 : 1)
}

if (json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(formatReport(report))
}
process.exit(report.ok ? 0 : 1)
