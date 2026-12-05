// src/core/selftest.mjs
//
// Offline self-checks: the questions a user actually has when a lane is dark,
// answered without a network round trip and without touching a credential.
//
// diagnose() in supervisor.mjs asks the *provider* things (does the models
// endpoint answer, is the key accepted). This asks the *plugin* things: is the
// package wired the way the hosts expect, is the build we think we are running,
// and can each parser agree with a known-good fixture. A failure here means the
// installation is wrong, not that the service is down — a distinction that is
// otherwise very hard to make from a chat log.

import { buildInfo } from "./version.mjs"

/**
 * run({ pkg, exports, parseInfinall, parseArena }) -> { ok, checks[] }
 *
 * Every check is { name, ok, detail }. Nothing throws: a self-test that fails
 * loudly is useless at exactly the moment it is needed.
 */
export function run({ pkg, exports: surfaces, parseInfinall, parseArena } = {}) {
  const checks = []
  const add = (id, name, ok, detail) => checks.push({ id, name, ok: Boolean(ok), detail })

  // 1. The host-facing entry points exist and are shaped correctly.
  if (surfaces) {
    const v1 = surfaces.v1
    if (v1) {
      const names = Object.keys(v1)
      add(
        "v1-exports-plugins-only",
        "1.x entry exports only plugins",
        names.every((n) => typeof v1[n] === "function") && !("_internal" in v1),
        names.join(", ") || "empty"
      )
    }
    const v2 = surfaces.v2?.default
    add(
      "v2-entry-shape",
      "2.x entry has {id, setup}",
      Boolean(v2 && typeof v2.id === "string" && typeof v2.setup === "function"),
      v2?.id || "missing default export"
    )
  }

  // 2. The package metadata that decides what a host loads. that decides what a host loads.
  if (pkg) {
    add("pkg-main-1x", "main points at the 1.x entry", pkg.main === "./opencode.mjs", pkg.main || "missing")
    add(
      "pkg-exports-2x",
      "exports['.'] points at the 2.x entry",
      pkg.exports?.["."] === "./opencode2.mjs",
      pkg.exports?.["."] || "missing"
    )
    add(
      "pkg-no-deps",
      "no runtime dependencies",
      !pkg.dependencies || Object.keys(pkg.dependencies).length === 0,
      `${Object.keys(pkg.dependencies || {}).length} declared`
    )
  }

  // 3. Parsers agree with fixtures produced by the sites' own shape.
  if (parseInfinall) {
    const cases = [
      ['"Hello"', "text"],
      ['{"type":"model","model":"m"}', "model"],
      ['{"type":"context","used":42}', "context"],
      ['{"type":"error","message":"boom"}', "error"]
    ]
    const bad = cases.filter(([payload, kind]) => parseInfinall(payload).kind !== kind)
    add("parser-infinall", "infinall parser matches its fixtures", bad.length === 0, bad.map(([p]) => p).join(" | ") || "all 4")
  }

  if (parseArena) {
    const cases = [
      ['a0:"hi"', "text"],
      ['ag:"think"', "reasoning"]
    ]
    const bad = cases.filter(([line, kind]) => parseArena(line).kind !== kind)
    add("parser-arena", "arena parser matches its fixtures", bad.length === 0, bad.map(([l]) => l).join(" | ") || "all 2")
  }

  // 4. The build is identifiable from a log line alone.
  const build = buildInfo()
  add("build-identifiable", "build is identifiable", Boolean(build.version && build.runtime), `${build.version} on ${build.runtime}`)

  return { ok: checks.every((c) => c.ok), checks }
}

/**
 * report(result) -> string
 *
 * One line per check, shortest useful form: what a user pastes into a bug.
 */
export function report(result) {
  const lines = [`self-test: ${result.ok ? "pass" : "FAIL"}`]
  for (const c of result.checks) {
    lines.push(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`)
  }
  return lines.join("\n")
}
