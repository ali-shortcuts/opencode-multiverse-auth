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
 * @typedef {Object} AuthCredential
 * @property {"email" | "cookie" | "refresh_token" | "access_token" | "session"} kind
 * @property {string} value
 * @property {string} [email]
 * @property {string} [password]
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
 * @property {string} [notice]
 * @property {string} [authScheme]
 * @property {Object} [extraHeaders]
 */

export {}
