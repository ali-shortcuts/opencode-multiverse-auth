// @ts-check
// src/core/version.mjs
//
// One place that answers "what am I running". Without this, a bug report says
// "the plugin is broken" and there is no way to tell a stale build from a new
// one, or Bun from Node, which is where most differences have come from.

import { readFileSync } from "node:fs"

/**
 * @typedef {Object} BuildInfo
 * @property {string} version
 * @property {string} runtime
 * @property {string} runtimeVersion
 * @property {string} node
 */

/** @type {BuildInfo | null} */
let cached = null

/**
 * buildInfo() -> { version, runtime, runtimeVersion, node }
 *
 * Read once and cached: this runs on every log line that carries it.
 *
 * @returns {BuildInfo}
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

  // Bun is not a standard global; read it through a cast so the checker
  // does not need a Bun type declaration.
  const bun = /** @type {{ Bun?: { version?: string } }} */ (globalThis).Bun
  const isBun = typeof bun !== "undefined"
  const info = {
    version,
    runtime: isBun ? "bun" : "node",
    runtimeVersion: isBun ? String(bun?.version || "?") : String(process.versions?.node || "?"),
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
