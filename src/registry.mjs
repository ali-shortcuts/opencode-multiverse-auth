import { createHash } from "node:crypto"
import { normaliseBaseURL, joinPath } from "./core/url.mjs"
import { createTransport, createRawTransport, fetchWithRedirects } from "./core/http.mjs"
import { createCache, createBreaker, credentialIdentity } from "./core/cache.mjs"
import { readError, isAbsent, safeErrorMessage } from "./core/errors.mjs"
import { annotateModels, extractModels, indexModelNames, readModelCatalogue } from "./core/models.mjs"
import { catalogueCacheKey, loadCatalogue, saveCatalogue } from "./core/catalogue-cache.mjs"
import { normaliseUsage } from "./core/usage.mjs"
import { makeLogger } from "./core/log.mjs"
import { probeContract } from "./core/probe.mjs"
import { diagnose } from "./core/supervisor.mjs"
import { parseJsonSafe } from "./core/session.mjs"
import { openVault, defaultVaultPath } from "./core/vault.mjs"
import { buildInfo } from "./core/version.mjs"
import { createDiagnostics, statusClassOf } from "./core/diagnostics.mjs"
import { observeResponseTime, recommendationRequest, recommendModels } from "./core/recommendations.mjs"
import { createToolReplayLedger } from "./core/tool-replay.mjs"
import { openDuckAiBrowser } from "./auth/duckai-browser.mjs"

// The version has ONE source: package.json, read at runtime by
// src/core/version.mjs. A hardcoded copy here drifted (2.1.0 while the
// package was 2.2.0) and made the User-Agent lie; never duplicate it.

function positiveInt(value, fallback, maximum) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) return fallback
  return Math.min(n, maximum)
}

function trimTrailingSlashes(path) {
  let end = path.length
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--
  return path.slice(0, end)
}

const CONVERSATION_HEADER = "x-multiverse-conversation-id"
const AGENT_SCOPE_HEADER = "x-multiverse-agent-scope"
const TOOL_TURN_KEY_HEADER = "x-multiverse-tool-turn-key"

function toolReplayError(status, code, message) {
  return Response.json({ error: { message, type: "tool_turn_guard", code } }, { status })
}

function conversationScope(headers) {
  const session = sessionKey(headers?.get(CONVERSATION_HEADER)) ?? sessionKey(headers?.get("x-opencode-session"))
  if (!session) return undefined
  const agentScope = headers?.get(AGENT_SCOPE_HEADER)
  // The NUL separator cannot be present in an accepted session header.
  return /^[a-f0-9]{64}$/.test(agentScope || "") ? `${session}\0agent:${agentScope}` : session
}

function sessionKey(value) {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,256}$/.test(value) ? value : undefined
}

export function defineProvider(adapter) {
  return async function plugin(_input, options = {}) {
    const opts = { ...adapter.defaults, ...(options || {}) }
    const log = makeLogger(adapter.id, Boolean(opts.debug))

    const cfg = {
      id: opts.providerId || adapter.id,
      label: adapter.label,
      apiBase: adapter.requiresApiBase && !opts.apiBase && !adapter.defaults.apiBase
        ? ""
        : normaliseBaseURL(opts.apiBase, adapter.label),
      modelsPath: opts.modelsPath,
      usagePath: opts.usagePath,
      checkinPath: opts.checkinPath,
      oauthTokenPath: opts.oauthTokenPath,
      chatPath: opts.chatPath || "/chat/completions",
      timeoutMs: positiveInt(opts.timeoutMs, 120_000, 600_000),
      // Idle watchdog for a stream that goes quiet: abort only when no
      // chunk arrives for this long (0 disables it). Lanes that do not
      // set it get the shared STREAM_LIMITS default (120s), so adding
      // this field changes no existing lane's behaviour.
      idleTimeoutMs: positiveInt(opts.idleTimeoutMs, 120_000, 600_000),
      metaTimeoutMs: positiveInt(opts.metaTimeoutMs, 20_000, 120_000),
      maxRetries: positiveInt(opts.maxRetries, 2, 5),
      modelsTtlMs: positiveInt(opts.modelsTtlMs, 600_000, 86_400_000),
      usageTtlMs: positiveInt(opts.usageTtlMs, 45_000, 600_000)
    }

    const executable = adapter.executable !== false

    const runtime = {
      apiBase: cfg.apiBase,
      modelsPath: cfg.modelsPath,
      usagePath: cfg.usagePath,
      authScheme: opts.authScheme || adapter.authScheme || "bearer"
    }

    const meta = {
      get authScheme() {
        return runtime.authScheme
      },
      authPrefix: opts.authPrefix || adapter.authPrefix || "Bearer",
      label: cfg.label,
      userAgent:
        opts.userAgent ||
        (adapter.bridge
          ? opts.browserUA || adapter.defaults.browserUA
          : `opencode-multiverse-auth/${buildInfo().version} (${cfg.id})`),
      clientTag: "magpie",
      extraHeaders: { ...(adapter.extraHeaders || {}), ...(opts.extraHeaders || {}) }
    }

    const cache = createCache()
    const breaker = createBreaker({ threshold: 3, coolDownMs: 60_000 })

    // Structured diagnostics are opt-in and disabled by default. A host
    // opts in with `diagnostics: true` (an in-memory sink it can read via
    // the plugin's `diagnostics` property) or by passing its own sink
    // (an object with a record(event) method). Nothing is recorded unless
    // the host asks for it, and the sink only ever sees allowlisted
    // fields — never a prompt, an answer, or a credential.
    const diag =
      opts.diagnostics === true
        ? createDiagnostics({ enabled: true })
        : opts.diagnostics && typeof opts.diagnostics.record === "function"
          ? opts.diagnostics
          : null
    const transports = new Map()
    let activeSingleAccount = null
    let webSessionNoticeShown = false

    // --- bridge mode: per-account contexts ---------------------------------

    const accounts = new Map()

    function accountFor(credential) {
      // Full SHA-256 digest as the Map key: two credentials must never share
      // one account context (the old 32-bit fingerprint could collide).
      const key = credentialIdentity(adapter.id, credential)
      let account = accounts.get(key)
      if (account) return account

      const raw = createRawTransport({
        origin: runtime.apiBase,
        timeoutMs: cfg.timeoutMs,
        maxRedirects: adapter.strictBridgeRoutes ? 0 : undefined,
        log
      })

      account = {
        credential,
        key,
        opts,
        // Rotated refresh tokens outlive the process; auth.json keeps the
        // token the user pasted, which the site invalidates on rotation.
        vault:
          opts.vault === false
            ? null
            : openVault({
                providerId: adapter.id,
                path: opts.vaultPath || defaultVaultPath(),
                log
              }),
        userAgent: meta.userAgent,
        state: new Map(),
        raw,
        // Single-flight per logical operation (access token, session, …)
        // so concurrent chat calls never double-refresh one account.
        singleFlight(op, loader) {
          const map = (this._inflight ??= new Map())
          const running = map.get(op)
          if (running) return running
          // Register before invoking loader, including synchronous throws.
          const promise = Promise.resolve().then(loader).finally(() => map.delete(op))
          map.set(op, promise)
          return promise
        }
      }
      account.catalogueCacheKey = catalogueCacheKey(adapter.id, runtime.apiBase, key)
      accounts.set(key, account)
      return account
    }

    // The most recent credential a browser sign-in captured into the
    // vault, for the loader fallback when the host provides none. The
    // vault is the safety net, not the primary store: the host normally
    // persists the credential it was given (auth.json).
    function capturedCredential() {
      if (opts.vault === false) return null
      try {
        const vault = openVault({
          providerId: adapter.id,
          path: opts.vaultPath || defaultVaultPath(),
          log
        })
        const captured = vault.captured()
        if (!captured || typeof captured.value !== "string" || !captured.value) return null
        return { kind: captured.kind || "access", value: captured.value }
      } catch {
        return null
      }
    }

    // Guard against a credential with no account context (still needed for
    // the meta endpoints used by non-bridge tooling).
    function tokenOf(auth) {
      const credential = adapter.credentialOf?.(auth)
      if (credential) return credential.value
      if (!auth) return null
      if (auth.type === "api" && auth.key) return String(auth.key).trim()
      if (auth.type === "oauth" && auth.access) return String(auth.access).trim()
      return null
    }

    function transportFor(token, { meta: isMeta = false } = {}) {
      const key = `${credentialIdentity(adapter.id, token)}:${isMeta ? "meta" : "chat"}`
      let found = transports.get(key)
      if (!found) {
        found = createTransport({
          token,
          baseURL: runtime.apiBase,
          meta,
          timeoutMs: isMeta ? cfg.metaTimeoutMs : cfg.timeoutMs,
          mode: isMeta ? "meta" : "chat",
          networkRetries: Math.min(cfg.maxRetries, 1),
          log
        })
        transports.set(key, found)
      }
      return found
    }

    function guardAccount(credential) {
      if (adapter.allowMultiAccount !== false) return
      const fingerprint = credentialIdentity(adapter.id, credential)
      const key = accounts.get(fingerprint)?.key ?? fingerprint
      if (activeSingleAccount && activeSingleAccount !== key) {
        throw new Error(`${adapter.label} web bridge supports one account per plugin instance. Restart the host after switching accounts, or use the separate Arena API provider.`)
      }
      activeSingleAccount = key
    }

    // The fetch magpie calls. Chat completions are translated by the
    // adapter; everything else (rare) is proxied untouched.
    function visibleModels(models, account) {
      return adapter.selectCatalogueModels
        ? adapter.selectCatalogueModels(models, account?.state.get("catalogueModes"), opts)
        : models
    }

    function bridgeFetch(account) {
      const chatPath = trimTrailingSlashes(cfg.chatPath || "/chat/completions")
      const modelsPath = new URL(joinPath(runtime.apiBase, "/models")).pathname
      const exactChatPath = new URL(joinPath(runtime.apiBase, chatPath)).pathname
      return async function bridge(input, init = {}) {
        const url =
          input instanceof Request
            ? new URL(input.url)
            : new URL(String(input), `${runtime.apiBase}/`)

        // The bridge fetch serves one lane only: requests aimed at another
        // origin are refused instead of being proxied (no open proxy).
        const allowedOrigin = new URL(runtime.apiBase).origin
        if (url.origin !== allowedOrigin) {
          return new Response(
            JSON.stringify({
              error: {
                message: `Blocked request to unexpected origin: ${url.origin}`,
                type: "invalid_request"
              }
            }),
            { status: 403, headers: { "content-type": "application/json" } }
          )
        }

        // magpie posts chat requests at <apiBase>/chat/completions; the
        // suffix match keeps working whatever path the apiBase carries.
        const method = (init.method || input?.method || "GET").toUpperCase()
        if (cfg.modelsPath && method === "GET" && trimTrailingSlashes(url.pathname) === modelsPath) {
          await ensureCatalogue(account)
          const models = visibleModels(account.state.get("catalogue") || adapter.fallbackModels || {}, account)
          return Response.json({
            object: "list",
            data: Object.values(models).map(({ id }) => ({
              id,
              object: "model",
              created: 0,
              owned_by: adapter.id
            }))
          })
        }
        const isChat = method === "POST" && (adapter.strictBridgeRoutes ? url.pathname === exactChatPath : url.pathname.endsWith(chatPath))

        if (!isChat) {
          if (adapter.strictBridgeRoutes) {
            return Response.json({ error: { message: "Only the configured models and chat routes are available.", type: "invalid_request" } }, { status: 404 })
          }
          const passthrough = await account.raw(url, {
            method: init.method || input?.method || "GET",
            headers: init.headers,
            body: init.body ?? null
          })
          return passthrough
        }

        const rawBody = init.body ?? (input instanceof Request ? await input.text() : "{}")
        const parsed =
          typeof rawBody === "string"
            ? parseJsonSafe(rawBody)
            : rawBody && typeof rawBody === "object"
              ? rawBody
              : {}
        if (!parsed || typeof parsed !== "object") {
          return new Response(
            JSON.stringify({
              error: { message: "Chat request body is not a JSON object.", type: "invalid_request" }
            }),
            { status: 400, headers: { "content-type": "application/json" } }
          )
        }

        // A cancelled request must stop upstream work, not just the client's
        // read side. Without forwarding this, magpie or the user cancels and
        // the lane keeps generating — burning quota for an answer nobody will
        // see, and holding the account's single-flight slot.
        const signal = init.signal || (input instanceof Request ? input.signal : undefined)
        const started = performance.now()
        let reservation
        let toolCallsIssued = false

        try {
          const headers = adapter.conversationSessions
            ? new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
            : null
          const scope = conversationScope(headers)
          const turnKey = adapter.toolTurnReplayGuard ? headers?.get(TOOL_TURN_KEY_HEADER) : null
          if (turnKey != null && Array.isArray(parsed.tools) && parsed.tools.length > 0) {
            if (!scope || !sessionKey(turnKey)) return toolReplayError(400, "tool_turn_key_invalid",
              "A tool-turn key requires a stable conversation session and 1–256 ASCII letters, digits or ._:-.")
            let ledger = account.state.get("toolReplayLedger")
            if (!ledger) {
              ledger = createToolReplayLedger()
              account.state.set("toolReplayLedger", ledger)
            }
            reservation = ledger.reserve(scope, turnKey)
            if (reservation.state === "in-flight") return toolReplayError(409, "tool_turn_in_flight",
              "This tool turn is already in progress. Wait for the original response.")
            if (reservation.state === "issued") return toolReplayError(409, "tool_turn_already_issued",
              "Tool calls were already issued for this turn. Check the original response or tool result before taking another action.")
            if (reservation.state === "full") return toolReplayError(429, "tool_turn_guard_full",
              "This account has too many protected tool turns. Wait rather than starting an unprotected retry.")
          }
          const response = await adapter.chat(account, parsed, {
            conversationSession: scope,
            onToolCallsIssued: reservation ? () => { toolCallsIssued = true } : undefined,
            ensureCatalogue: () => ensureCatalogue(account),
            opts,
            cfg,
            log,
            signal,
            // Bound to the signal so every upstream call inherits it.
            fetch: signal
              ? (url, options = {}) =>
                  account.raw(url, { ...options, signal: options.signal || signal })
              : account.raw
          })
          const elapsedMs = performance.now() - started
          const liveModels = account.state.get("catalogue")
          // Compare only plain streaming calls with exact IDs. JSON and tool
          // turns have different buffering; a 2xx is not stream completion.
          if (opts.modelTiming === true && parsed.stream === true && !parsed.tools?.length &&
            response?.ok && !signal?.aborted &&
            typeof parsed.model === "string" && parsed.model !== "arena-direct" &&
            liveModels && Object.hasOwn(liveModels, parsed.model) && !account.state.has("catalogueFailure")) {
            const timings = account.state.get("modelTimings") || new Map()
            observeResponseTime(timings, parsed.model, elapsedMs)
            account.state.set("modelTimings", timings)
          }
          diag?.record({
            provider: cfg.id,
            operation: "chat",
            statusClass: statusClassOf(response?.status ?? 200),
            durationMs: performance.now() - started,
            retryCount: 0,
            cacheHit: false,
            breakerState: "closed",
            // The response body is a stream the client has not read yet,
            // so the completion reason is honestly unknown here — not
            // "complete". A host that consumes the stream can record the
            // completion itself through the sink.
            streamCompletion: signal?.aborted ? "aborted" : "unknown"
          })
          return response
        } catch (error) {
          diag?.record({
            provider: cfg.id,
            operation: "chat",
            statusClass: signal?.aborted ? "abort" : "error",
            durationMs: performance.now() - started,
            retryCount: 0,
            cacheHit: false,
            breakerState: "closed",
            streamCompletion: signal?.aborted ? "aborted" : "error"
          })
          log.debug(`bridge chat failed: ${error?.message || error}`)
          return new Response(
            JSON.stringify({
              error: {
                message: safeErrorMessage(error?.message || "Bridge request failed"),
                type: "upstream_error"
              }
            }),
            { status: 502, headers: { "content-type": "application/json" } }
          )
        } finally {
          reservation?.finish?.(toolCallsIssued)
        }
      }
    }

    const probeState = new Map()

    function scheduleProbe(token) {
      // Discovery is an explicit opt-in for provider contracts that require a
      // configured base. Those lanes must never guess endpoint paths or auth.
      if (opts.autodetect === false || adapter.bridge || adapter.requiresApiBase) return
      const account = credentialIdentity(adapter.id, token)
      if (probeState.has(account)) return
      probeState.set(account, "started")

      probeContract({
        origin: cfg.apiBase,
        token,
        timeoutMs: Math.min(cfg.metaTimeoutMs, 8000),
        log
      })
        .then((contract) => {
          if (!contract) return
          const changed =
            contract.apiBase !== runtime.apiBase ||
            contract.modelsPath !== runtime.modelsPath ||
            contract.authScheme !== runtime.authScheme
          if (!changed) return

          runtime.apiBase = contract.apiBase
          runtime.modelsPath = contract.modelsPath
          runtime.authScheme = contract.authScheme
          transports.clear()
          cache.clear()
          log.debug(
            `contract updated: ${contract.apiBase}${contract.modelsPath} via ${contract.authScheme}`
          )
        })
        .catch(() => {})
    }

    async function callMeta(token, path, init, { ttlMs, kind }) {
      if (!path) return { absent: true }

      const account = credentialIdentity(adapter.id, token)
      const breakerKey = `${account}:${kind}`
      const started = Date.now()

      if (breaker.isOpen(breakerKey)) {
        log.debug(`${kind} short-circuited for this account`)
        diag?.record({
          provider: cfg.id,
          operation: kind,
          statusClass: "skipped",
          durationMs: Date.now() - started,
          retryCount: 0,
          cacheHit: false,
          breakerState: "open"
        })
        return { skipped: true }
      }

      const cacheKey = `${account}:${kind}`
      let loaded = false

      const result = await cache.resolve(cacheKey, ttlMs, async () => {
        loaded = true
        try {
          const response = await transportFor(token, { meta: true })(
            joinPath(runtime.apiBase, path),
            init
          )

          if (isAbsent(response.status)) {
            breaker.recordSuccess(breakerKey)
            return { absent: true }
          }

          if (!response.ok) {
            breaker.recordFailure(breakerKey)
            return { error: await readError(response), status: response.status }
          }

          breaker.recordSuccess(breakerKey)
          return { data: await response.json().catch(() => ({})) }
        } catch (error) {
          breaker.recordFailure(breakerKey)
          return { error: safeErrorMessage(error?.message || `${kind} failed`) }
        }
      })

      if (result?.error) cache.invalidate(cacheKey)

      diag?.record({
        provider: cfg.id,
        operation: kind,
        statusClass: result?.absent
          ? "absent"
          : result?.error
            ? statusClassOf(result.status ?? 502)
            : "2xx",
        durationMs: Date.now() - started,
        retryCount: 0,
        cacheHit: !loaded,
        breakerState: breaker.isOpen(breakerKey) ? "open" : "closed"
      })

      return result
    }

    return {
      // The diagnostics sink, when the host opted in (diagnostics: true).
      // null when diagnostics are off, so a host can tell at a glance.
      diagnostics: diag,

      // OpenCode 1.x / Magpie provide the actual session on this hook. Keep
      // the hint on the local bridge request; the adapter builds fresh
      // headers and never forwards it to the provider.
      ...(adapter.conversationSessions ? {
        async "chat.headers"(input, output) {
          const providerId = input?.model?.providerID ?? input?.provider?.id
          const id = sessionKey(input?.sessionID)
          if (providerId !== cfg.id || !id || !output?.headers) return
          output.headers[CONVERSATION_HEADER] = id
          const agent = typeof input?.agent === "string" ? input.agent.trim() : ""
          delete output.headers[AGENT_SCOPE_HEADER]
          if (agent && agent.length <= 256) {
            output.headers[AGENT_SCOPE_HEADER] = createHash("sha256").update(agent).digest("hex")
          }
        }
      } : {}),

      config: async (config) => {
        config.provider ??= {}
        config.provider[cfg.id] ??= {
          name: cfg.label,
          npm: adapter.sdk || "@ai-sdk/openai-compatible",
          ...(cfg.apiBase ? { api: cfg.apiBase } : {}),
          models: executable ? visibleModels(adapter.fallbackModels) : {}
        }
      },

      auth: {
        provider: cfg.id,

        methods: adapter.methods(opts),

        actions: adapter.bridge
          ? [
              { id: "provider-health", label: "Check provider health and installed version" },
              { id: "recommend-models", label: "Recommend models from this account" },
              { id: "duckai-browser", label: "Open Duck.ai in browser (no sign-in)" },
              ...(adapter.actions || [])
            ]
          : adapter.actions || [],

        async loader(getAuth) {
          const auth = await getAuth()

          if (!executable) {
            return {
              baseURL: cfg.apiBase,
              fetch: async () => Response.json({
                error: {
                  code: "BROWSER_ONLY",
                  message: `${adapter.label} is browser-only; no programmable model route is available.`
                }
              }, { status: 501 })
            }
          }

          if (adapter.requiresApiBase && !cfg.apiBase) {
            throw new Error(`${adapter.label} requires ASKAI_API_BASE or an explicitly configured official API base URL.`)
          }

          if (adapter.bridge) {
            // The host normally persists the credential it was given
            // (auth.json). When it provides none — a host that does not
            // persist the authorize result — fall back to the credential
            // a browser sign-in captured into the vault.
            const credential = adapter.credentialOf(auth) || capturedCredential()
            if (!credential) {
              throw new Error(
                `No usable ${cfg.label} credential. ${adapter.methods(opts)[0]?.label || ""}`
              )
            }
            guardAccount(credential)
            if (adapter.webSession && !webSessionNoticeShown) {
              webSessionNoticeShown = true
              log.warn("This web bridge uses your own account session. Review the provider terms before use; the official API, when available, is a separate entry.")
            }
            const account = accountFor(credential)

            // Warm the session in the background; the first chat must not
            // pay the sign-in latency if it can be avoided.
            Promise.resolve()
              .then(() =>
                adapter.session
                  ? adapter.session(account).catch(() => {})
                  : adapter.accessToken
                    ? adapter.accessToken(account).catch(() => {})
                    : undefined
              )
              .catch(() => {})

            // Prefetch the model catalogue when the lane publishes one.
            if (cfg.modelsPath) {
              void ensureCatalogue(account)
            }

            return {
              baseURL: cfg.apiBase,
              fetch: bridgeFetch(account)
            }
          }

          const token = tokenOf(auth)
          if (!token && adapter.authScheme !== "none") return {}

          if (token.length < (adapter.minTokenLength ?? 8)) {
            throw new Error(`The ${cfg.label} token looks too short.`)
          }

          guardAccount(token)

          callMeta(token, runtime.modelsPath, { method: "GET" }, {
            ttlMs: cfg.modelsTtlMs,
            kind: "models"
          }).catch(() => {})

          scheduleProbe(token)

          return {
            baseURL: cfg.apiBase,
            fetch: transportFor(token)
          }
        },

        async refresh(auth) {
          if (adapter.bridge) {
            const credential = adapter.credentialOf(auth)
            if (!credential) return auth
            const account = accountFor(credential)
            if (adapter.refreshAuth) {
              const next = await adapter.refreshAuth(auth, account)
              const rotated = adapter.credentialOf(next)
              if (rotated) {
                const key = credentialIdentity(adapter.id, rotated)
                if (key !== account.key && (!accounts.has(key) || accounts.get(key) === account)) {
                  if (account.rotationKey && account.rotationKey !== key) accounts.delete(account.rotationKey)
                  accounts.set(key, account)
                  account.rotationKey = key
                }
              }
              return next
            }
            return auth
          }

          if (auth?.type !== "oauth" || !auth.refresh) return auth
          const expiresSoon = !auth.expires || auth.expires - Date.now() < 60_000
          if (!expiresSoon) return auth

          const response = await fetchWithRedirects(fetch, joinPath(cfg.apiBase, cfg.oauthTokenPath), {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/json"
            },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: auth.refresh,
              ...(opts.oauthClientId ? { client_id: opts.oauthClientId } : {})
            })
          })

          if (!response.ok) {
            throw new Error(`${cfg.label} token refresh failed: ${await readError(response)}`)
          }

          const data = await response.json()

          return {
            type: "oauth",
            access: data.access_token || auth.access,
            refresh: data.refresh_token || auth.refresh,
            expires: data.expires_in
              ? Date.now() + Number(data.expires_in) * 1000
              : auth.expires
          }
        },

        async usage(getAuth) {
          const auth = await getAuth()
          const token = tokenOf(auth)

          // A lane with no usage endpoint can still report what it measured.
          // This is a real reading from the run stream, so it is preferred
          // over an empty window list.
          if (adapter.contextUsage && adapter.bridge) {
            const credential = adapter.credentialOf(auth)
            if (!credential) return { error: "Not signed in", windows: [] }
            try {
              const measured = adapter.contextUsage(accountFor(credential), {
                contextLimit: opts.contextLimit
              })
              if (measured?.windows?.length) return measured
            } catch {}
          }

          if (!token) return { error: "Not signed in", windows: [] }

          const result = await callMeta(token, runtime.usagePath, { method: "GET" }, {
            ttlMs: cfg.usageTtlMs,
            kind: "usage"
          })

          if (result.skipped) return { plan: cfg.label, windows: [] }
          if (result.absent) return { plan: cfg.label, windows: [] }
          if (result.error) return { error: result.error, windows: [] }

          try {
            return adapter.mapUsage
              ? adapter.mapUsage(result.data, cfg.label)
              : normaliseUsage(result.data, cfg.label)
          } catch (error) {
            return { error: safeErrorMessage(error?.message || "Usage could not be parsed"), windows: [] }
          }
        },

        async checkin(getAuth) {
          const auth = await getAuth()
          const token = tokenOf(auth)
          if (!token) return { ok: false, message: "Not signed in" }

          if (!cfg.checkinPath) {
            return { ok: false, message: `No check-in on ${cfg.label}` }
          }

          cache.invalidate(`${credentialIdentity(adapter.id, token)}:checkin`)

          const result = await callMeta(token, cfg.checkinPath, { method: "POST" }, {
            ttlMs: 0,
            kind: "checkin"
          })

          if (result.skipped) return { ok: false, message: "Check-in is resting" }
          if (result.absent) return { ok: false, message: "No check-in on this plan" }
          if (result.error) return { ok: false, message: result.error }

          cache.invalidate(`${credentialIdentity(adapter.id, token)}:usage`)

          return { ok: true, message: result.data?.message || "Checked in" }
        },

        async action(name, getAuth, payload) {
          // Duck.ai is browser-only and needs no host auth or action payload.
          if (name === "duckai-browser" && adapter.bridge) return openDuckAiBrowser()
          const auth = await getAuth?.()
          const token = tokenOf(auth)

          if (name === "refresh-usage") {
            if (token) {
              cache.invalidate(`${credentialIdentity(adapter.id, token)}:usage`)
              cache.invalidate(`${credentialIdentity(adapter.id, token)}:models`)
            }
            if (adapter.bridge) {
              const credential = adapter.credentialOf(auth)
              if (credential) {
                const account = accountFor(credential)
                void ensureCatalogue(account, { force: true })
              }
            }
            return { ok: true, message: "Usage will be read again" }
          }

          if (name === "refresh-models" && adapter.bridge) {
            const credential = adapter.credentialOf(auth) || capturedCredential()
            if (!credential) return { ok: false, message: "Not signed in" }
            const account = accountFor(credential)
            const ok = await ensureCatalogue(account, { force: true })
            return {
              ok,
              message: ok
                ? `Model catalogue refreshed (${Object.keys(account.state.get("catalogue")).length} models).`
                : "Live model catalogue unavailable; keeping the last usable list or bundled fallback."
            }
          }

          if (name === "clear-cache") {
            cache.clear()
            for (const account of accounts.values()) {
              account.state.delete("catalogueUpdatedAt")
              account.state.delete("catalogueRetryAt")
            }
            return { ok: true, message: "Metadata cache cleared" }
          }

          if (name === "refresh-session" && adapter.bridge) {
            const credential = adapter.credentialOf(auth)
            if (!credential) return { ok: false, message: "Not signed in" }
            try {
              const account = accountFor(credential)
              if (adapter.session) {
                const session = await adapter.session(account, { force: true })
                return {
                  ok: Boolean(session),
                  message: session
                    ? "Session is fresh."
                    : "Session refresh failed — see the plugin log."
                }
              }
              if (adapter.accessToken) {
                const access = await adapter.accessToken(account, { force: true })
                return { ok: Boolean(access), message: "Access token refreshed." }
              }
            } catch (error) {
              return { ok: false, message: safeErrorMessage(error?.message || "Session refresh failed") }
            }
          }

          if (name === "recommend-models" && adapter.bridge) {
            const request = recommendationRequest(payload)
            if (!request) return {
              ok: false,
              message: "Use profile general, fast, coding, or long-context; minContext must be an integer and tools a boolean."
            }
            const credential = adapter.credentialOf(auth) || capturedCredential()
            if (!credential) return { ok: false, message: "Sign in to get account-specific model recommendations." }
            const account = accountFor(credential)
            if (!await ensureCatalogue(account)) {
              return { ok: false, message: "Live catalogue unavailable. Run refresh-models; no models were guessed from a fallback." }
            }
            const source = visibleModels(account.state.get("catalogue") || {}, account)
            const result = recommendModels(source, account.state.get("modelTimings"), request)
            const chat = adapter.chatReadiness?.(account, { catalogue: "live", modelCount: result.eligibleCount })?.verification ?? "not-checked"
            const basis = result.ranking === "observed-response-ready" ? "ordered by observed response-ready time when available"
              : result.ranking === "declared-context" ? "ordered by declared context" : "in catalogue order (not a speed ranking)"
            const readiness = chat === "browser-verification-required" ? " Arena still requires browser verification." : ""
            const suggestions = result.models.map(({ name }) => safeErrorMessage(name)).join(", ")
            return {
              ok: result.models.length > 0, profile: request.profile, chat, ...result,
              message: result.models.length
                ? `${suggestions} — ${basis}.${readiness} No chat was sent and the selected model was not changed.`
                : `No model in this account's catalogue matches the requested bridge capabilities.${readiness}`
            }
          }

          if (name === "provider-health" && adapter.bridge) {
            const build = { ...buildInfo() }
            const prefix = `${cfg.label} · v${build.version} (${build.runtime} ${build.runtimeVersion}).`
            const credential = adapter.credentialOf(auth) || capturedCredential()
            if (!credential) {
              return {
                ok: false, build, auth: "not-signed-in", catalogue: "not-checked", modelCount: 0,
                chat: "not-checked", message: `${prefix} Sign in to check the live catalogue. No chat was sent.`
              }
            }

            // Respect the catalogue cooldown and share in-flight requests with
            // the picker. Explicit refresh-models is available to retry now.
            const account = accountFor(credential)
            const available = await ensureCatalogue(account)
            const models = account.state.get("catalogue")
            const failure = available ? undefined : account.state.get("catalogueFailure")
            const catalogue = available ? "available" : models ? "cached" : "unavailable"
            const modelCount = Object.keys(visibleModels(models || {}, account)).length
            const authState = failure === "session-unavailable" || failure === "unauthorized"
              ? "session-unavailable" : "credential-configured"
            const readiness = adapter.chatReadiness?.(account, { catalogue: available ? "live" : catalogue, modelCount })
            const chat = readiness?.verification || "not-checked"
            const explanation = available
              ? `Catalogue available (${modelCount} selectable models).`
              : `${models ? `Showing ${modelCount} cached models` : "Live catalogue unavailable"}${failure ? ` (${failure})` : ""}.`
            const next = chat === "browser-verification-required"
              ? "Arena requires browser verification; use arena-open-browser to test directly."
              : chat === "one-attempt-available" ? "One attempt is staged; Arena must still accept it."
                : "Chat execution has not been tested."
            return {
              ok: available && modelCount > 0 && chat !== "browser-verification-required",
              build, auth: authState, catalogue, modelCount, chat,
              ...(failure ? { failure } : {}),
              message: `${prefix} ${explanation} ${next} No chat was sent.`
            }
          }

          if (name === "arena-chat-readiness" && adapter.chatReadiness) {
            const credential = adapter.credentialOf(auth)
            if (!credential) return { ok: false, verification: "not-signed-in", message: "Not signed in. Use arena-open-browser to sign in and test in Arena." }
            const account = accountFor(credential)
            const live = await ensureCatalogue(account, { force: true })
            const models = account.state.get("catalogue")
            return adapter.chatReadiness(account, {
              catalogue: live ? "live" : models ? "cached" : "unavailable",
              modelCount: Object.keys(visibleModels(models || {}, account)).length
            })
          }

          if (name === "arena-mode-models" && adapter.mapModelModes) {
            const credential = adapter.credentialOf(auth)
            if (!credential) return { ok: false, message: "Not signed in" }
            const account = accountFor(credential)
            const refreshed = await ensureCatalogue(account)
            const modes = account.state.get("catalogueModes")
            return modes ? {
              ok: true,
              stale: !refreshed,
              modes,
              message: "Arena catalogue: Coding " + (modes.coding.sections.length ? modes.coding.models.length : "not listed") +
                "; Agent " + (modes.agent.sections.length ? modes.agent.models.length : "not listed") +
                ". Only models also listed for Direct Chat can run in this bridge."
            } : { ok: false, message: "Arena mode catalogue unavailable." }
          }

          if (name === "set-recaptcha-token" && adapter.setRecaptchaToken) {
            const credential = adapter.credentialOf(auth)
            if (!credential) return { ok: false, message: "Not signed in" }
            return adapter.setRecaptchaToken(accountFor(credential), typeof payload === "string" ? payload : payload?.token)
          }

          if (name === "self-test") {
            // Offline: checks the installation, not the service. A failure
            // here means the package is wired wrong, which is a different
            // problem from a lane being down.
            try {
              const { run, report } = await import("./core/selftest.mjs")
              const { parseInfinallEvent, parseArenaLine } = await import("./core/sse.mjs")
              const v1 = await import("../opencode.mjs")
              const v2 = await import("../opencode2.mjs")
              const pkgText = await import("node:fs").then((fs) =>
                fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
              )
              const result = run({
                pkg: JSON.parse(pkgText),
                exports: { v1, v2 },
                parseInfinall: parseInfinallEvent,
                parseArena: parseArenaLine
              })
              return { ok: result.ok, message: report(result), checks: result.checks }
            } catch (error) {
              return { ok: false, message: `Self-test could not run: ${safeErrorMessage(error?.message || error)}` }
            }
          }

          if (name === "diagnose") {
            if (!token) return { ok: false, message: "Not signed in" }
            const view = {
              ...cfg,
              apiBase: runtime.apiBase,
              modelsPath: runtime.modelsPath,
              usagePath: runtime.usagePath
            }
            try {
              const report = await diagnose({
                cfg: view,
                token,
                transport: adapter.bridge
                  ? accountFor(adapter.credentialOf(auth)).raw
                  : transportFor(token, { meta: true }),
                log
              })
              const message = adapter.notice
                ? `${report.message} — ${adapter.notice}`
                : report.message
              return { ok: report.ok, message, checks: report.checks }
            } catch (error) {
              return { ok: false, message: safeErrorMessage(error?.message || "Diagnose failed") }
            }
          }

          if (adapter.action) {
            try {
              return await adapter.action(name, {
                token,
                cfg,
                log,
                vaultPath: opts.vaultPath,
                vaultEnabled: opts.vault !== false
              })
            } catch (error) {
              return { ok: false, message: safeErrorMessage(error?.message || "Action failed") }
            }
          }

          return { ok: false, message: `Unknown action: ${name}` }
        }
      },

      provider: {
        id: cfg.id,

        async models(provider, { auth } = {}) {
          if (!executable) return {}
          if (adapter.requiresApiBase && !cfg.apiBase) return {}
          const known = !adapter.strictBridgeRoutes && Object.keys(provider?.models || {}).length
            ? provider.models
            : executable ? annotateModels(adapter.fallbackModels, "fallback", { executable: true }) : {}
          const token = tokenOf(auth)

          if (adapter.bridge) {
            const credential = adapter.credentialOf(auth) || capturedCredential()
            if (!credential) return visibleModels(known)
            const account = accountFor(credential)
            await ensureCatalogue(account)
            return visibleModels(account.state.get("catalogue") || known, account)
          }

          if (!token && adapter.authScheme !== "none") return known

          const result = await callMeta(token, runtime.modelsPath, { method: "GET" }, {
            ttlMs: cfg.modelsTtlMs,
            kind: "models"
          })

          const persistentKey = catalogueCacheKey(adapter.id, runtime.apiBase, credentialIdentity(adapter.id, token || "anonymous"))
          if (result.skipped || result.absent || result.error) {
            return loadCatalogue(persistentKey)?.models || known
          }

          try {
            const models = adapter.mapModels
              ? adapter.mapModels(result.data, adapter.modelDefaults)
              : extractModels(result.data, adapter.modelDefaults)

            if (!Object.keys(models).length) return loadCatalogue(persistentKey)?.models || known
            const verified = annotateModels(models, "remote", { executable: true })
            saveCatalogue(persistentKey, verified)
            return verified
          } catch {
            return known
          }
        }
      }
    }

    // Share a single refresh between startup, the host's model picker and
    // chat model resolution. A temporary failure must not freeze discovery
    // until restart or replace a previously useful account-specific list.
    async function ensureCatalogue(account, { force = false } = {}) {
      if (!cfg.modelsPath) return false
      return account.singleFlight("model-catalogue", async () => {
        const now = Date.now()
        if (!force && now < (account.state.get("catalogueRetryAt") ?? 0)) return false
        if (!force && now - (account.state.get("catalogueUpdatedAt") ?? -Infinity) < cfg.modelsTtlMs) {
          return true
        }
        let failure = "transport-error"
        try {
          if (!adapter.bridge && !force && !account.state.has("catalogue")) {
            const persisted = loadCatalogue(account.catalogueCacheKey)
            if (persisted) {
              account.state.set("catalogue", persisted.models)
              account.state.set("catalogueByName", indexModelNames(persisted.models))
              account.state.set("catalogueUpdatedAt", persisted.verifiedAt)
              account.state.set("catalogueSource", "cache")
            }
          }
          if (!force && account.state.has("catalogue") && now - (account.state.get("catalogueUpdatedAt") ?? 0) < cfg.modelsTtlMs) return true
          const session = adapter.session ? await adapter.session(account) : ""
          if (adapter.session && !session) {
            failure = "session-unavailable"
            throw new Error("No catalogue session")
          }
          const headers = session
            ? adapter.headers(account, session, { accept: "application/json" })
            : { accept: "application/json", "user-agent": account.userAgent }
          const signal = AbortSignal.timeout(cfg.metaTimeoutMs)
          const response = await account.raw(cfg.modelsPath, { method: "GET", headers, signal })
          if (!response.ok) {
            void response.body?.cancel().catch(() => {})
            failure = response.status === 401 ? "unauthorized" : response.status === 403 ? "access-denied"
              : response.status === 402 ? "payment-required" : response.status === 429 ? "rate-limited" : "upstream-error"
            throw new Error(`Catalogue HTTP ${response.status}`)
          }
          const payload = await readModelCatalogue(response, signal)
          const models = adapter.mapModels
            ? adapter.mapModels(payload, adapter.modelDefaults)
            : extractModels(payload, adapter.modelDefaults)
          const modes = adapter.mapModelModes?.(payload, models)
          const hasModeSections = modes && (modes.coding.sections.length || modes.agent.sections.length)
          if (!models || (!Object.keys(models).length && !hasModeSections && !adapter.isAuthoritativeEmptyCatalogue?.(payload))) {
            failure = "invalid-catalogue"
            throw new Error("No usable catalogue entries")
          }

          if (modes) account.state.set("catalogueModes", modes)
          const verified = annotateModels(models, "remote", { verifiedAt: Date.now(), executable: true })
          account.state.set("catalogueByName", indexModelNames(verified))
          account.state.set("catalogue", verified)
          account.state.set("catalogueUpdatedAt", Date.now())
          account.state.set("catalogueSource", "remote")
          if (!adapter.bridge) saveCatalogue(account.catalogueCacheKey, verified)
          account.state.delete("catalogueRetryAt")
          account.state.delete("catalogueFailure")
          log.debug(`${adapter.id}: catalogue loaded with ${Object.keys(models).length} models`)
          return true
        } catch {
          account.state.set("catalogueRetryAt", Date.now() + 10_000)
          account.state.set("catalogueFailure", failure)
          if (account.state.has("catalogue")) account.state.set("catalogueSource", "cache")
          log.debug(`${adapter.id}: live catalogue unavailable; keeping the last usable list`)
          return false
        }
      })
    }
  }
}
