# Browser-only security model

See [AGENTS.md](AGENTS.md) for the mandatory project policy.

## Credentials and Google

The plugin never requests Google passwords, API keys, cookie paste, OAuth client secrets, email/password login, CAPTCHA tokens, full storage-state imports, or payment details. The user explicitly authorized a second connection path: importing an existing own-site JSON cookie file into a fresh local browser profile, not using it as an HTTP credential. Select Continue with Google yourself on the provider's actual website where available. No Google OAuth registration is implemented by this package. A host `oauth` method is just its asynchronous browser-flow interface.

Guest access is allowed only when the website allows it. Google can reject an automation-controlled browser. The plugin does not use stealth, fingerprint impersonation or a challenge solver to change that decision. It cannot prove which sign-in method a human manually selected.

## Browser profiles are sensitive

Each account connection gets a random UUID directory scoped to its fixed site. Unix directories are created as 0700; traversal and symlink profiles are refused. On Windows protect the directory with user-only ACLs. The host stores a UUID/provider marker, not an upstream credential. Possession of a profile reference alone is not a remote bearer token, but local filesystem access to the corresponding profile can expose the account session.

After sign-in or explicit site-cookie import, cookies and other session data stay browser-managed. The cookie importer never reads the everyday browser or imports Google cookies. Cookie-file imports are not a workaround for quotas, CAPTCHAs, payment or site restrictions; server-side sessions can still be invalid. **They are not guaranteed to be encrypted by this application.** Profile directories, backups and the local computer must be protected. Do not set `MULTIVERSE_BROWSER_DIR` to a shared, synced, version-controlled or web-served directory. The plugin does not open the user's existing everyday Chrome profile.

Pending/cancelled sign-ins close their managed context and attempt profile cleanup. Process crashes or force-kills may leave browser processes or temporary profiles; close/delete them locally. Successful profiles persist until explicitly removed. The `forget` command removes local data, not server-side sessions. Revoke those on the website separately. Disconnect in the host as well.

## Confirmation listener

The short-lived listener binds only to IPv4 loopback. It uses a random 256-bit route, exact Host and Origin checks, empty-body POST confirmation, no-store, restrictive CSP, request timeouts and a five-minute expiry. Browser mode contains no credential fields and accepts only empty confirmation. Explicit cookie mode additionally accepts one multipart JSON file (64 KiB, 100 cookies, selected-site domains only); it rejects unrelated/Google/expired/partitioned cookies and never echoes filenames or values. It does not accept raw Cookie headers or OAuth redirect data. Uploaded bytes are bounded and buffers are cleared after parsing, but JavaScript cannot guarantee cryptographic erasure of every in-memory copy. The original local file is not deleted by the plugin. Never expose it via a tunnel or bind it to all interfaces. It is for a local desktop host, not a remote web preview/mobile login service.

## Website data and prompts

Each new conversation uses a new tab and an explicit New Chat action with an empty-chat check. Valid continuations reuse that scoped tab and send only the new turn; exact explicit-ID retries return the last cached answer without submission. Same-profile operations serialize; no cookie jar or catalogue is shared between account/site profiles. The initial transcript is typed as plain text; later history is verified by hashes and the visible previous response. Closed/changed/uncertain conversations fail rather than being replayed. Managed tabs are bounded and expire; metadata and the last answer are memory-only. Restart does not implement website-thread resumption. Model discovery uses a reusable catalogue tab, not New Chat. The website may store it server-side or share it according to its own policies. Closing a tab does not erase server history. Arena's public page specifically warns about disclosure; do not send confidential content without reviewing the provider's terms.

There is no direct upstream HTTP transport or fallback in the browser runtime. The website's own JavaScript still uses its backend normally. The reserved `.invalid` SDK base is intercepted in-process; it is not an outbound API destination. The plugin validates model IDs against current UI options, rejects unsupported attachments/tools/parameters and does not auto-retry a clicked Send. Host-initiated retries are outside this process: disable them in the host too. Cancelling closes the request tab; it cannot guarantee that generation/billing already started on a website is cancelled server-side.

Selector configuration is trusted local code-adjacent configuration: a wrong selector can click the wrong control. Review mappings manually, test them on non-sensitive text, and do not accept a mapping suggested by an untrusted web page without review. The driver fails on ambiguous controls/responses, old answers, unreadable model lists or unconfirmed completion; it cannot infer all website error messages. In particular, a site error rendered inside a normal assistant bubble needs a reviewed error selector to distinguish it reliably.

## Diagnostics and tests

No production HAR, tracing, screenshots, network interception, storage export or raw browser error logging. The optional `inspect` command prints bounded control metadata (tag, id, role, class, visibility), not text/field values/cookies. Even metadata may be site-specific: review it before sharing. Never attach profile data, private HTML, conversation screenshots or login callback URLs to an issue.

Real-browser tests run against synthetic fixtures with outbound requests blocked. They do not log in to Google or bypass website defenses. Independent legacy core utilities are retained for compatibility/testing but are not provider transports. No active provider uses the old token vault or HTTP retry utilities.

## Reporting

Report security issues privately through the repository's security reporting channel if enabled. Otherwise contact the maintainer without publishing credentials or exploit data. Include a redacted description and version, not a token, profile, trace or account export.
