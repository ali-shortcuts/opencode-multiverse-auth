// src/core/version.mjs
//
// One place that answers "what am I running". Without this, a bug report says
// "the plugin is broken" and there is no way to tell a stale build from a new
// one, or Bun from Node, which is where most differences have come from.

import { readFileSync } from "node:fs"

let cached = null

/**
 * buildInfo() -> { version, runtime, runtimeVersion, node }
 *
 * Read once and cached: this runs on every log line that carries it.
 */
export function buildInfo() {
  if (cached) return cached

  let version = "unknown"
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
    version = String(pkg.version || "unknown")
  } catch {
    // A packaged or bundled build may not ship package.json next to us.
  }

  const isBun = typeof globalThis.Bun !== "undefined"
  const info = {
    version,
    runtime: isBun ? "bun" : "node",
    runtimeVersion: isBun ? String(globalThis.Bun.version || "?") : String(process.versions?.node || "?"),
    node: String(process.versions?.node || "?")
  }
  cached = info
  return info
}

/** banner() -> "opencode-multiverse-auth/2.1.0 bun 1.4.5" — safe to log. */
export function banner() {
  const b = buildInfo()
  return `opencode-multiverse-auth/${b.version} ${b.runtime} ${b.runtimeVersion}`
}
