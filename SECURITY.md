# Browser-only security model

See [AGENTS.md](AGENTS.md) for the mandatory project policy.

## Credentials and Google

The plugin never requests Google passwords, API keys, OAuth client secrets, email/password login, CAPTCHA tokens, full storage-state imports, or payment details. The latest owner revision makes host option two an empty local own-site JSON cookie textarea, not Google sign-in. It validates selected-site data before launching a fresh local browser, applies cookies before fixed-site navigation and never uses them as HTTP credentials. Missing maps disable the field and refuse import/confirmation before parsing or startup. The older explicit CLI file import remains separate. Select Continue with Google yourself on the provider's actual website where available. No Google OAuth registration is implemented by this package. A host `oauth` method is just its asynchronous browser-flow interface.

Guest access is allowed only when the website allows it. Google can reject an automation-controlled browser. The plugin does not use stealth, fingerprint impersonation or a challenge solver to change that decision. It cannot prove which sign-in method a human manually selected.

## Browser profiles are sensitive

Each account connection gets a random UUID directory scoped to its fixed site. Unix directories are created as 0700; traversal and symlink profiles are refused. On Windows protect the directory with user-only ACLs. The host stores a UUID/provider marker, not an upstream credential. Possession of a profile reference alone is not a remote bearer token, but local filesystem access to the corresponding profile can expose the account session.

After sign-in or explicit site-cookie import, cookies and other session data stay browser-managed. The cookie importer never reads the everyday browser or imports Google cookies. Cookie imports are not a workaround for quotas, CAPTCHAs, payment or site restrictions; server-side sessions can still be invalid. **They are not guaranteed to be encrypted by this application.** Profile directories, backups and the local computer must be protected. Do not set `MULTIVERSE_BROWSER_DIR` to a shared, synced, version-controlled or web-served directory. The plugin does not open the user's existing everyday Chrome profile.

A cookie importer validates the entire JSON export before its first browser mutation. The host text-entry path also validates before browser launch. Once a browser mutation is attempted, a later mutation/navigation failure requires a fresh connection; a second import cannot be applied to that potentially partial profile. Invalid text/files rejected before launch or mutation may be corrected. Initial authorization launch failures remove only the fresh, never-connected profile, not existing account data.

Pending/cancelled sign-ins close their managed context and attempt profile cleanup. Process crashes or force-kills may leave browser processes or temporary profiles; close/delete them locally. Successful profiles persist until explicitly removed. The `forget` command removes local data, not server-side sessions. Revoke those on the website separately. Disconnect in the host as well.

## Confirmation listener

The short-lived listener binds only to IPv4 loopback. It uses a random 256-bit route, exact Host and Origin checks, empty-body POST confirmation, no-store, restrictive CSP, request timeouts and a five-minute expiry. Browser mode contains no credential fields and accepts only empty confirmation. The explicit host cookie-entry mode accepts one URL-encoded JSON textarea value, with the encoded request bounded separately from the decoded 64 KiB/100-cookie export. The legacy CLI file mode accepts one bounded multipart JSON file (same decoded limits and selected-site domains only); it rejects unrelated/Google/expired/partitioned cookies and never echoes filenames or values. It does not accept raw Cookie headers or OAuth redirect data. Input bytes are bounded and buffers are cleared after parsing, but JavaScript cannot guarantee cryptographic erasure of every in-memory copy. The original local file is not deleted by the plugin. Never expose it via a tunnel or bind it to all interfaces. It is for a local desktop host, not a remote web preview/mobile login service.

## Website data and prompts

Each new conversation uses a new tab and an explicit New Chat action with an empty-chat check. Valid continuations reuse that scoped tab and send only the new turn; exact explicit-ID retries return the last cached answer without submission. Same-profile operations serialize; no cookie jar or catalogue is shared between account/site profiles. The initial transcript is typed as plain text; later host history is verified by hashes, and every previously accepted visible final answer is checked against its ordered in-memory hash. The browser prefix is rechecked after composer input before dispatch and before accepting a new response, not only when entering a continuation. These checks cover the mapped assistant text, not hidden website state or unmapped user-message DOM. Closed/changed/uncertain conversations fail rather than being replayed. Managed tabs are bounded and expire; metadata and the last answer are memory-only. Restart does not implement website-thread resumption. Model discovery uses a reusable catalogue tab, not New Chat. The website may store it server-side or share it according to its own policies. Closing a tab does not erase server history. Arena's public page specifically warns about disclosure; do not send confidential content without reviewing the provider's terms.

There is no direct upstream HTTP transport or fallback in the browser runtime. The website's own JavaScript still uses its backend normally. The reserved `.invalid` SDK base is intercepted in-process; it is not an outbound API destination. The plugin validates model IDs against current UI options, rejects unsupported attachments/tools/parameters and does not auto-retry a clicked Send. Host-initiated retries are outside this process: disable them in the host too. Cancelling closes the request tab; it cannot guarantee that generation/billing already started on a website is cancelled server-side.

Selector configuration is trusted local code-adjacent configuration: a wrong selector can click the wrong control. Review mappings manually, test them on non-sensitive text, and do not accept a mapping suggested by an untrusted web page without review. The driver fails on ambiguous controls/responses, old answers, unreadable model lists or unconfirmed completion; it cannot infer all website error messages. In particular, a site error rendered inside a normal assistant bubble needs a reviewed error selector to distinguish it reliably.

The local SDK bridge limits input to 512,000 UTF-8 bytes. Request streams are counted incrementally and cancelled on overflow or caller cancellation instead of buffering an unbounded body before checking size. This is only in-process compatibility input, not an upstream HTTP endpoint.

OpenCode 2.x forwards the original request body stream directly into the local bridge, rather than reading it all or teeing it through a Request clone. Overflow/cancellation can therefore reach the producer. If the loader lacks a local fetch function, the adapter fails closed; it never uses SDK/global fetch as a replacement. A host-registration failure attempts disposal of the already-created provider hooks before continuing with other providers.

## Diagnostics and tests

No production HAR, tracing, screenshots, network interception, storage export or raw browser error logging. The optional `inspect` command prints bounded control metadata (tag, id, role, class, visibility), not text/field values/cookies. Even metadata may be site-specific: review it before sharing. Never attach profile data, private HTML, conversation screenshots or login callback URLs to an issue.

Real-browser tests run against synthetic fixtures with outbound requests blocked. They do not log in to Google or bypass website defenses. Independent legacy core utilities are retained for compatibility/testing but are not provider transports. No active provider uses the old token vault or HTTP retry utilities.

## Reporting

Report security issues privately through the repository's security reporting channel if enabled. Otherwise contact the maintainer without publishing credentials or exploit data. Include a redacted description and version, not a token, profile, trace or account export.

## Agent harness and local MCP tools

MCP runs on stdio only with a 1 MiB inbound framing-buffer bound; it opens no HTTP server and offers no OAuth/token/cookie-paste tool. It uses the standard local protocol SDK, not an upstream provider SDK. All model discovery/chat still use BrowserRuntime. Tool errors are sanitized. Stdout is reserved for protocol messages, and normal stdin/signal shutdown disposes managed resources; concurrent disposal callers await the same cleanup.

A separate explicit graphical `connect <site> [--google | --cookies]` CLI flow authorizes an owner-controlled profile. The harness stores only fixed-site UUID references in connections.json; writes are owner-only on Unix, atomic and single-writer. Only a failed pre-commit save cleans the newly authorized unused profile where possible. Successful rename with pending cleanup preserves the referenced profile and reports a bounded status; uncertain locks are not bypassed. Windows still requires user-only filesystem ACLs. Existing browser profiles remain sensitive and browser-managed. Missing profile references fail instead of creating replacement guest sessions. Close another host using the same profile; browser locks are not bypassed.

Harness/MCP calls require explicit agent/conversation identity, reuse the existing bounded account queues and reject native tools/attachments through the runtime. At most 32 browser operations may be pending in one harness. Agent labels are logical namespaces chosen by a trusted local orchestrator, not security principals. Do not expose the process to untrusted clients or let website output select another agent's scope. Website text is returned as untrusted data, never executed as host tools. Claude Code MCP integration is not an Anthropic API or replacement primary model; DeepSeek is not an added provider or API fallback.

## Conversation identity and uncertain replay guards

All provided conversation identity aliases must be valid and equal; a primary header cannot hide an invalid alias or body identifier. Only generated v4 UUID conversation IDs are reserved, rather than the entire conv- prefix. Exact uncertain requests are fingerprinted within the site/account/agent namespace, not by a replaceable host key or model, and are checked before creating a replacement conversation. Changing key/model therefore cannot trigger a repeat of that same uncertain turn. Independent agents do not share closed/uncertain-request tombstones. Existing completed explicit-ID caches remain readable without dispatch. Guards are memory-only and exact, not protection against a trusted caller intentionally rephrasing prompts, selecting another identity, or restarting the process. Agent labels remain logical scopes, not authentication principals.

## Configuration and queue resource bounds

Local browser/connection configuration is read through a shared regular-file reader bounded by actual UTF-8 byte capacity (128,000 and 32,768 bytes respectively). It checks file size before allocating its bounded buffer and allows only one extra byte to detect concurrent file growth. Non-regular descriptors and filesystem errors yield fixed codes without path contents. Options are shape-validated before merging; invalid scalar/null selectors or browser channels cannot silently reactivate defaults. Doctor does not echo invalid option values.

Runtime queues cap pending operations at 32 per profile and 64 per site runtime. Slots are released only when the queued operation settles, not when an external cancellation race returns; abort floods therefore cannot retain an unlimited chain behind one slow browser operation. Queued cancellation is checked again before executing. Close-tool signals propagate through the harness into this queue, preventing an aborted queued close from later closing a tab. This does not undo a close already started or stop server-side generation that already began.
