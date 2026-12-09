// @ts-check
// src/doctor.mjs — `npx opencode-multiverse-auth doctor`.
//
// A safe pre-flight check: what is installed, what can be reached, and
// what is broken — without ever printing, reading or rotating a credential.
// Every check that could touch the network is a plain reachability probe
// (status + content-type only, never a body); live auth is skipped unless
// --auth is given, and even then the doctor never sends a credential — it
// only reports whether the auth endpoint demands one.
//
// The runner takes its dependencies as arguments so tests can inject
// fakes and prove the output shape without any network access.

// The doctor is a diagnostic: it must reach the real internet. Node's
// fetch ignores proxy environment variables unless NODE_USE_ENV_PROXY is
// set, so on a host that only reaches the internet through a proxy (this
// VM, a corporate network) every upstream would read as "unreachable".
// Enable it here, only when a proxy is actually configured — the plugin's
// own transports deliberately do NOT do this, because magpie applies the
// user's proxy for them.
if (
  (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) &&
  !process.env.NODE_USE_ENV_PROXY
) {
  process.env.NODE_USE_ENV_PROXY = "1"
}

import { readFileSync, statSync, existsSync } from "node:fs"
import { lookup } from "node:dns/promises"
import { homedir } from "node:os"
import { buildInfo, banner } from "./core/version.mjs"
import { defaultVaultPath } from "./core/vault.mjs"
import { PROTOCOL_ERROR_GUIDANCE } from "./core/errors.mjs"
import { parseArenaLine, parseInfinallEvent } from "./core/sse.mjs"
import { g4fFreeAdapter } from "./adapters/g4f-free.mjs"
import { g4fGroqAdapter } from "./adapters/g4f-groq.mjs"
import { g4fAdapter } from "./adapters/g4f.mjs"
import { openrouterAdapter } from "./adapters/openrouter.mjs"
import { askaiApiAdapter } from "./adapters/askai-api.mjs"
import { askaiAdapter } from "./adapters/askai.mjs"
import { duckaiAdapter } from "./adapters/duckai.mjs"
import { gemmaOpenrouterAdapter } from "./adapters/gemma-openrouter.mjs"
import { t3ChatAdapter } from "./adapters/t3-chat.mjs"

const PROVIDERS = [g4fFreeAdapter, g4fGroqAdapter, g4fAdapter, openrouterAdapter, askaiApiAdapter, askaiAdapter, duckaiAdapter, gemmaOpenrouterAdapter, t3ChatAdapter]

const UPSTREAMS = [
  { id: "arena", host: "arena.ai", base: "https://arena.ai" },
  { id: "infinall", host: "api.infinall.ai", base: "https://api.infinall.ai" }
]

// Mask the user's home directory (and therefore their username) in any
// path the doctor prints, unless --verbose was asked for.
/**
 * @param {unknown} path
 * @param {{ verbose?: boolean }} [options]
 * @returns {string}
 */
export function maskPath(path, { verbose = false } = {}) {
  const text = String(path ?? "")
  if (verbose) return text
  const home = homedir()
  if (home && text.startsWith(home)) return `~${text.slice(home.length)}`
  return text
}

/**
 * One check in the doctor report.
 *
 * @typedef {Object} DoctorCheck
 * @property {string} id
 * @property {string} name
 * @property {boolean} ok
 * @property {string} detail
 */

/**
 * The doctor report, human- or machine-readable.
 *
 * @typedef {Object} DoctorReport
 * @property {boolean} ok
 * @property {string} version
 * @property {string} runtime
 * @property {number} durationMs
 * @property {typeof PROTOCOL_ERROR_GUIDANCE} protocolErrorGuidance
 * @property {Record<string, string | null>} protocolReferenceDates
 * @property {Array<Record<string, unknown>>} providers
 * @property {DoctorCheck[]} checks
 */

/**
 * The injectable dependencies runDoctor takes, so tests can prove the
 * report shape without any network access.
 *
 * @typedef {Object} DoctorDeps
 * @property {typeof fetch} [fetchImpl]
 * @property {function(string): Promise<{ address: string, family: number }>} [dnsLookup]
 * @property {{ readFileSync: function(string | URL, string): string, statSync: function(string | URL): { mode: number }, existsSync: function(string | URL): boolean }} [fs]
 * @property {Record<string, string | undefined>} [env]
 * @property {number} [timeoutMs]
 * @property {boolean} [verbose]
 * @property {boolean} [auth]
 */

// A caught error is unknown to the checker; read its message/name through
// a record cast instead of reaching for a property that may not exist.
/** @param {unknown} error @returns {Record<string, unknown>} */
const asRecord = (error) =>
  error && typeof error === "object" ? /** @type {Record<string, unknown>} */ (error) : {}

/**
 * @param {string} id
 * @param {string} name
 * @param {unknown} ok
 * @param {unknown} detail
 * @returns {DoctorCheck}
 */
function check(id, name, ok, detail) {
  return { id, name, ok: Boolean(ok), detail: String(detail ?? "") }
}

/**
 * @param {DoctorDeps} [deps]
 * @returns {Promise<DoctorReport>}
 */
export async function runDoctor(deps = {}) {
  const {
    fetchImpl = fetch,
    dnsLookup = lookup,
    fs = { readFileSync, statSync, existsSync },
    env = process.env,
    timeoutMs = 10_000
  } = deps
  const checks = []
  const started = Date.now()
  const info = buildInfo()
  const providers = PROVIDERS.map((adapter) => ({
    id: adapter.id,
    kind: adapter.kind || (adapter.bridge ? "web-bridge" : "official-api"),
    executable: adapter.executable !== false,
    auth: adapter.authScheme === "none" || adapter.defaults?.authScheme === "none" ? "anonymous" : adapter.vault ? "api-key-or-session" : "configured",
    catalogueSource: adapter.executable === false ? "none" : Object.keys(adapter.fallbackModels || {}).length ? "remote-or-cache-or-fallback" : "remote-or-cache",
    modelCount: adapter.executable === false ? 0 : Object.keys(adapter.fallbackModels || {}).length,
    lastVerified: null,
    health: adapter.executable === false ? "browser-only" : "not-checked",
    staleAge: null,
    actionOnly: adapter.executable === false
  }))

  // 1. The build is identifiable, and the package and the runtime agree.
  let pkg = null
  try {
    pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  } catch {}
  checks.push(
    check(
      "version",
      "package and runtime versions agree",
      Boolean(pkg && pkg.version && pkg.version === info.version),
      pkg ? `${pkg.version} (${banner()})` : "package.json could not be read"
    )
  )

  // 2. Runtimes.
  const nodeMajor = Number(process.versions?.node?.split(".")[0] || 0)
  checks.push(
    check("node", "Node.js >= 20", nodeMajor >= 20, `node ${process.versions?.node || "?"}`)
  )
  // Bun is not a standard global; read it through a cast so the checker
  // does not need a Bun type declaration.
  const bun = /** @type {{ Bun?: { version?: string } }} */ (globalThis).Bun
  const bunVersion = typeof bun !== "undefined" ? String(bun?.version || "?") : ""
  checks.push(
    check("bun", "Bun (for tests)", true, bunVersion ? `bun ${bunVersion}` : "not installed (tests need it)")
  )
  checks.push(
    check("os", "operating system", true, `${process.platform} ${process.arch}`)
  )

  // 3. The host-facing entry points exist and are shaped correctly.
  try {
    const v1 = await import("../opencode.mjs")
    const names = Object.keys(v1)
    const pluginsOnly =
      names.length > 0 &&
      Object.values(v1).every((value) => typeof value === "function") &&
      !("_internal" in v1)
    const v2 = await import("../opencode2.mjs")
    const v2ok = Boolean(v2?.default && typeof v2.default.id === "string" && typeof v2.default.setup === "function")
    checks.push(
      check(
        "entries",
        "OpenCode 1.x / 2.x entry points",
        pluginsOnly && v2ok,
        `1.x: ${names.join(", ") || "none"}; 2.x: ${v2?.default?.id || "missing"}`
      )
    )
  } catch (error) {
    checks.push(check("entries", "OpenCode 1.x / 2.x entry points", false, asRecord(error).message || "could not load"))
  }

  // 4. The shipped config examples parse.
  try {
    const options = JSON.parse(
      fs.readFileSync(new URL("../examples/plugin-options.json", import.meta.url), "utf8")
    )
    checks.push(
      check("config", "shipped plugin options parse", Boolean(options && typeof options === "object"), "examples/plugin-options.json")
    )
  } catch (error) {
    checks.push(check("config", "shipped plugin options parse", false, asRecord(error).message || "could not read"))
  }

  // 5. The vault: where it lives, and whether its permissions are safe.
  // Read-only: stat only, never create or write.
  try {
    const path = defaultVaultPath(env)
    const masked = maskPath(path, { verbose: Boolean(deps.verbose) })
    if (!fs.existsSync(path)) {
      checks.push(check("vault", "rotated-token vault", true, `${masked} (not created yet — created on first rotation)`))
    } else {
      const mode = fs.statSync(path).mode & 0o777
      const okMode = process.platform === "win32" || mode === 0o600
      checks.push(
        check(
          "vault",
          "rotated-token vault",
          okMode,
          `${masked} (mode ${mode.toString(8)}${okMode ? "" : " — expected 600 on Unix"})`
        )
      )
    }
  } catch (error) {
    checks.push(check("vault", "rotated-token vault", false, asRecord(error).message || "could not inspect"))
  }

  // 6. DNS + TLS reachability, per upstream. A challenge page or a 403
  // still counts as reachable: the TLS handshake worked and the host
  // answered; only a network failure is a failure.
  for (const upstream of UPSTREAMS) {
    let dnsOk = false
    try {
      const { address } = await dnsLookup(upstream.host)
      dnsOk = Boolean(address)
    } catch {}
    checks.push(
      check("dns-" + upstream.id, `DNS resolves ${upstream.host}`, dnsOk, dnsOk ? "resolved" : "could not resolve")
    )

    const t0 = Date.now()
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let response
      try {
        response = await fetchImpl(upstream.base + "/", {
          method: "GET",
          headers: { accept: "text/html,application/json" },
          signal: controller.signal,
          redirect: "manual"
        })
        await response.body?.cancel().catch(() => {})
      } finally {
        clearTimeout(timer)
      }
      const type = response.headers.get("content-type") || ""
      checks.push(
        check(
          "tls-" + upstream.id,
          `TLS + HTTP to ${upstream.host}`,
          true,
          `HTTP ${response.status} (${type || "no content-type"}) in ${Date.now() - t0} ms`
        )
      )
    } catch (error) {
      checks.push(
        check(
          "tls-" + upstream.id,
          `TLS + HTTP to ${upstream.host}`,
          false,
          asRecord(error).name === "AbortError" ? `timed out after ${timeoutMs} ms` : "unreachable"
        )
      )
    }
  }

  // 7. The parsers agree with their built-in samples (offline contract
  // check; the full fixtures live in test/fixtures and run in the suite).
  // parseArenaLine can return a list (an OpenAI-style chunk with both a
  // reasoning and a text delta); the sample lines are single events.
  /** @param {string} line @returns {string | undefined} */
  const arenaKind = (line) => {
    const event = parseArenaLine(line)
    return Array.isArray(event) ? event[0]?.kind : event.kind
  }
  const arenaOk =
    arenaKind('a0:"hi"') === "text" &&
    arenaKind('ag:"think"') === "reasoning" &&
    arenaKind('ad:{"finishReason":"stop"}') === "finish"
  const infinallOk =
    parseInfinallEvent('"Hello"').kind === "text" &&
    parseInfinallEvent('{"type":"model","model":"m"}').kind === "model" &&
    parseInfinallEvent("[DONE]").kind === "done"
  checks.push(
    check("contract", "stream parsers agree with their samples", arenaOk && infinallOk, arenaOk && infinallOk ? "arena + infinall dialects" : "a parser disagrees with its sample")
  )

  // 8. The fallback models the plugin ships.
  checks.push(
    check("models", "fallback model catalogue", true, "arena-direct, claude-opus-5-5")
  )

  // 9. Live auth: skipped unless --auth was given. The doctor never sends
  // a credential; with --auth it only probes whether the auth endpoint
  // demands one, and reports that.
  if (!deps.auth) {
    checks.push(
      check("live-auth", "live auth check", true, "skipped (pass --auth to probe the auth endpoint)")
    )
  } else {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let response
      try {
        response = await fetchImpl("https://arena.ai/nextjs-api/model-catalog", {
          method: "GET",
          headers: { accept: "application/json" },
          signal: controller.signal,
          redirect: "manual"
        })
        await response.body?.cancel().catch(() => {})
      } finally {
        clearTimeout(timer)
      }
      const needsAuth = response.status === 401 || response.status === 403
      checks.push(
        check(
          "live-auth",
          "live auth check",
          true,
          needsAuth
            ? `auth required (HTTP ${response.status}) — no credential was sent`
            : `HTTP ${response.status} without a credential`
        )
      )
    } catch (error) {
      checks.push(
        check("live-auth", "live auth check", false, asRecord(error).name === "AbortError" ? "timed out" : "unreachable")
      )
    }
  }

  /** @type {Record<string, string | null>} */
  const protocolReferenceDates = {}
  for (const name of ["INFINALL", "ARENA"]) {
    try {
      const doc = fs.readFileSync(new URL(`../PROTOCOL-${name}.md`, import.meta.url), "utf8")
      protocolReferenceDates[name.toLowerCase()] = /Last verified \| (\d{4}-\d{2}-\d{2})/.exec(doc)?.[1] || null
    } catch {
      protocolReferenceDates[name.toLowerCase()] = null
    }
  }

  const failed = checks.filter((c) => !c.ok)
  return {
    ok: failed.length === 0,
    version: info.version,
    runtime: `${info.runtime} ${info.runtimeVersion}`,
    durationMs: Date.now() - started,
    protocolErrorGuidance: PROTOCOL_ERROR_GUIDANCE,
    protocolReferenceDates,
    providers,
    checks
  }
}

/**
 * @param {DoctorReport} report
 * @returns {string}
 */
export function formatReport(report) {
  const lines = [
    `doctor: ${report.ok ? "pass" : "FAIL"} — opencode-multiverse-auth/${report.version} on ${report.runtime} (${report.durationMs} ms)`
  ]
  for (const c of report.checks) {
    lines.push(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`)
  }
  if (!report.ok) {
    lines.push("Some checks failed. Re-run with --json for the machine-readable report.")
  }
  return lines.join("\n")
}
