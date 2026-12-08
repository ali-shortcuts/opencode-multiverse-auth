// @ts-check
// src/core/types.mjs — the shared JSDoc types for the plugin.
//
// These are documentation, not runtime code: `// @ts-check` files import
// them with `import("./types.mjs").Adapter` so the type checker knows what
// an adapter, an account or a stream event is, without the runtime ever
// changing shape. Keep them honest: if a shape changes, change the typedef
// in the same commit.

/**
 * A credential as an adapter understands it. `value` is the secret itself
 * (a pasted cookie, an `email:password` pair, a refresh token) — it is
 * never logged, never returned to a caller, and never put in a diagnostic
 * event. `kind` says which shape `value` has.
 *
 * The kinds are the ones the adapters' credentialOf actually returns:
 * "refresh" (Infinall refresh_token), "access" (a bare JWT), "cookie"
 * (the Arena session cookie), "email" (an email:password pair, with the
 * split parts alongside), "oauth" (an OAuth token pair). The older
 * "refresh_token" / "access_token" / "session" names are kept for
 * compatibility with callers that used them.
 *
 * @typedef {Object} AuthCredential
 * @property {"email" | "cookie" | "refresh" | "access" | "oauth" | "refresh_token" | "access_token" | "session"} kind
 * @property {string} value
 * @property {string} [email]
 * @property {string} [password]
 * @property {string} [refresh]
 * @property {number} [expiresAt]
 */

/**
 * The sign-in declaration an adapter makes for the two-mode auth
 * system (see src/auth/). `strategies` is the order the orchestrator
 * tries them in; the rest are the endpoints and names the strategies
 * need. A field that is absent means the provider does not offer that
 * path — the strategy's isSupported returns false and the chain moves
 * on, instead of the orchestrator hard-coding a provider.
 *
 * @typedef {Object} AuthBlock
 * @property {Array<string>} [strategies]
 * @property {string} [loginUrl]
 * @property {string} [authorizeUrl]
 * @property {string} [tokenUrl]
 * @property {string} [tokenMintUrl]
 * @property {string} [tokenMintPath]
 * @property {string} [tokenMintMethod]
 * @property {string} [tokenPath]
 * @property {string} [probeUrl]
 * @property {string} [clientId]
 * @property {string} [scope]
 * @property {Array<string>} [cookieNames]
 * @property {Array<string>} [headerNames]
 * @property {string} [successMatcher]
 * @property {string} [challengeMatcher]
 */

/**
 * A provider as the sign-in orchestrator sees it: its id, its auth
 * block, and its probe — the one lightweight request that proves a
 * credential authenticates. The probe returns { ok: true, credential? }
 * or { ok: false, kind: "auth" | "challenge" | "error" }.
 *
 * @typedef {Object} SignInProvider
 * @property {string} id
 * @property {AuthBlock} auth
 * @property {function(AuthCredential, Object=): Promise<Object>} [probe]
 */

/**
 * One sign-in strategy: the same contract for a browser flow, a paste,
 * or an environment variable. isSupported says whether the provider
 * offers the path; begin returns the raw credential (a string, a
 * canonical { kind, value }, or an OAuth token response) or
 * { needsInput: true } when the caller must supply a value first;
 * onCapture receives a loopback payload (browser strategies only);
 * cancel aborts an in-flight begin.
 *
 * @typedef {Object} AuthStrategy
 * @property {string} id
 * @property {function(SignInProvider, Object=): boolean} isSupported
 * @property {function(Object): Promise<unknown>} begin
 * @property {function(Object): (string | null)} onCapture
 * @property {function(): void} cancel
 */

/**
 * The result of a sign-in attempt. A success carries the canonical
 * credential (the host needs it) and when it was verified; a failure
 * carries a stable code and a scrubbed message, never a credential.
 *
 * @typedef {Object} SignInResult
 * @property {boolean} ok
 * @property {AuthCredential} [credential]
 * @property {number} [lastVerifiedAt]
 * @property {string} [code]
 * @property {string} [message]
 * @property {string} state
 * @property {boolean} [needsInput]
 */

/**
 * The rotated-token vault handle openVault returns, plus the captured
 * namespace (schema v2). `capture` stores the credential a browser
 * sign-in captured, keyed by provider id; `captured` reads it back;
 * `forgetCaptured` removes it.
 *
 * @typedef {Object} VaultHandle
 * @property {string} path
 * @property {function(unknown): string} get
 * @property {function(unknown, unknown): boolean} set
 * @property {function(unknown): boolean} forget
 * @property {function({ kind: string, value: string }): boolean} capture
 * @property {function(): ({ kind: string, value: string, at: number } | null)} captured
 * @property {function(): boolean} forgetCaptured
 */

/**
 * The loopback capture server startCaptureServer returns: the URLs the
 * host and the browser use, the port, a promise for the attempt's
 * outcome, and close(). The result is { ok, kind?, reason? } — reason
 * is "timeout" | "closed" | "rejected" | "access_denied" or an error
 * code from the callback handler.
 *
 * @typedef {Object} CaptureServerHandle
 * @property {string} url
 * @property {string} captureUrl
 * @property {string} helperUrl
 * @property {number} port
 * @property {Promise<Object>} result
 * @property {function(): void} close
 */

/**
 * The context a strategy's begin receives: the provider it is signing
 * into, the caller's AbortSignal, the timeout, the log, and — for the
 * manual strategies — the pasted input. openBrowser: false means the
 * caller opens the URL itself (the host's authorize flow); onReady fires
 * once the loopback server is up, with the URLs the caller needs.
 *
 * @typedef {Object} StrategyContext
 * @property {SignInProvider} [provider]
 * @property {AbortSignal} [signal]
 * @property {number} [timeoutMs]
 * @property {{ debug?: function(...unknown): void }} [log]
 * @property {unknown} [input]
 * @property {boolean} [openBrowser]
 * @property {function(Object): void} [onReady]
 * @property {function(string): void} [onState]
 * @property {Record<string, string | undefined>} [env]
 */

/**
 * The part of an adapter the sign-in system needs: its id, its auth
 * block, and its probe. The full Adapter typedef covers the registry;
 * this is the smaller face the orchestrator and the host use, so an
 * adapter that only signs in (a test fake, a new lane) does not need
 * the whole registry surface.
 *
 * @typedef {Object} AuthAdapter
 * @property {string} id
 * @property {string} [label]
 * @property {AuthBlock} [auth]
 * @property {function(AuthCredential, Object=): Promise<Object>} [probeCredential]
 */

/**
 * One account's context in the registry: the credential, the transport
 * bound to it, the vault that holds its rotated tokens, and the mutable
 * per-account state (catalogue, usage, single-flight map). Two different
 * credentials never share one of these — the Map key is the full
 * credentialIdentity digest.
 *
 * @typedef {Object} AccountContext
 * @property {AuthCredential} credential
 * @property {string} key - the full SHA-256 credentialIdentity digest
 * @property {Object} opts - the plugin options this account was built with
 * @property {Object | null} vault - the rotated-token vault, or null when disabled
 * @property {string} userAgent
 * @property {Map<string, unknown>} state
 * @property {function(string, Object=): Promise<Response>} raw - the raw transport, bound to this account
 * @property {function(string, function(): Promise<unknown>): Promise<unknown>} singleFlight
 */

/**
 * One event from an upstream stream, as the parsers in sse.mjs return it.
 * `text` is model prose, `reasoning` is the model's thinking, `citations`
 * are the sources it cited, `finish` is the stop reason, `model` is the
 * model the site actually routed to, `context` is a usage count the site
 * reports, `done` is the end of the stream, `error` is an upstream
 * failure, and `ignore` is a line that carried nothing.
 *
 * @typedef {Object} StreamEvent
 * @property {"text" | "reasoning" | "citations" | "finish" | "model" | "context" | "done" | "error" | "ignore" | "media"} kind
 * @property {string} [text]
 * @property {string} [reasoning]
 * @property {Array<{url: string, title?: string}>} [citations]
 * @property {string} [finish]
 * @property {string} [model]
 * @property {number} [context]
 * @property {string} [message]
 * @property {unknown} [media]
 * @property {string} [prefix]
 */

/**
 * One validated tool call: a model asked for a tool that the request
 * actually declared, with arguments that parsed as JSON and fit the size
 * cap. The plugin never executes one — it only translates it into an
 * OpenAI-compatible `tool_calls` entry.
 *
 * @typedef {Object} ToolCall
 * @property {string} name
 * @property {Object} arguments
 * @property {string} [id]
 */

/**
 * The provider configuration the registry builds from the adapter
 * defaults plus the host's options. `timeoutMs` and friends are already
 * clamped to their ranges by the time an adapter sees them.
 *
 * @typedef {Object} ProviderConfig
 * @property {string} id
 * @property {string} label
 * @property {string} apiBase
 * @property {string} [modelsPath]
 * @property {string} [usagePath]
 * @property {string} [checkinPath]
 * @property {string} [oauthTokenPath]
 * @property {string} chatPath
 * @property {number} timeoutMs
 * @property {number} idleTimeoutMs
 * @property {number} metaTimeoutMs
 * @property {number} maxRetries
 * @property {number} modelsTtlMs
 * @property {number} usageTtlMs
 */

/**
 * A provider adapter: the per-lane implementation the registry wraps.
 * `bridge` lanes call the site directly from the host (their `chat` is a
 * web-bridge); non-bridge lanes speak an official API. Every method is
 * optional except `id`, `label`, `defaults` and `fallbackModels` — the
 * registry guards the rest.
 *
 * @typedef {Object} Adapter
 * @property {string} id
 * @property {string} label
 * @property {string} [sdk]
 * @property {boolean} [bridge]
 * @property {Object} defaults
 * @property {Object} modelDefaults
 * @property {Object} fallbackModels
 * @property {function(Object): Array<Object>} [methods]
 * @property {function(Object): (AuthCredential | null)} [credentialOf]
 * @property {function(AccountContext, Object=): Promise<string>} [session]
 * @property {function(AccountContext, Object=): Promise<string>} [refreshSession]
 * @property {function(AccountContext, string, Object=): Object} [headers]
 * @property {function(AccountContext, Object, Object): Promise<Response>} [chat]
 * @property {function(ReadableStream, string, AccountContext, Object=): Promise<Response>} [streamTurn]
 * @property {function(Object, Object): Promise<Response>} [toolTurn]
 * @property {function(Object, Object): Object} [mapModels]
 * @property {function(AccountContext, Object=): Promise<string>} [accessToken]
 * @property {function(string, Object): Promise<Object>} [action]
 * @property {AuthBlock} [auth]
 * @property {function(AuthCredential, Object=): Promise<Object>} [probeCredential]
 * @property {string} [notice]
 * @property {string} [authScheme]
 * @property {Object} [extraHeaders]
 */

export {}
