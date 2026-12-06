# Security

What this plugin guarantees, what it does not, and how to report a problem.

## Threat model

The plugin runs inside magpie, in the user's own process, on the user's own
machine. It holds a credential that has the same power as that user's browser
session at app.infinall.ai or arena.ai.

The threats it defends against are therefore:

1. **A page in another browser tab** reaching a local listener or a bridge port.
2. **Another local process** on a shared machine doing the same.
3. **The upstream service** returning something that is not what it claims
   (an error inside a 200, a redirect to another host).
4. **A third party reading a log, a crash dump, or a config file** containing a
   credential.
5. **One account's material** being used for another account's request.

What it does **not** defend against: an attacker who already controls the
user's process, filesystem, or browser session. At that point the credential is
already theirs, and no plugin-level measure changes that.

## Credentials at rest

| Where | What | Protection |
| --- | --- | --- |
| `auth.json` (magpie) | the token the user pasted | owned by magpie |
| vault file | rotated refresh tokens | `0600` in a `0700` dir, keyed by a SHA-256 of the pasted credential, capped at 64 entries |
| process memory | access tokens, session cookies | process lifetime only |

The vault deliberately does **not** store the credential it is keyed by — only
the hash, so reading the file does not reveal which account is which.
`vault: false` disables it entirely (a restart then needs a re-paste).

**File permissions are not encryption.** The vault file is `0600` in a
`0700` directory, which keeps other users on the same machine out — but the
tokens inside are stored in plaintext. Anyone who can read the file as the
same user (or as root) can read the tokens. If the machine itself is
compromised, the vault does not protect the credential; treat the file the
way you would treat a saved browser session.

## Credentials in transit

- Every outbound request carries the same-origin guard: a request aimed at any
  origin other than the configured `apiBase` is refused with a structured
  error, so the plugin is never an open proxy.
- HTTPS is required; `http:` is allowed only for loopback, so a local
  development lane works without weakening the rule.
- Redirects are handled manually (`redirect: "manual"` on every hop): only
  same-origin redirects are followed, at most 3, with no HTTPS-to-HTTP
  downgrade and loop detection. A redirect can never carry a credential
  header to another host, because a cross-origin hop is refused before it
  is made.
- The Supabase refresh is the one call to a different origin. It is made with a
  plain `fetch`, carries only the anon key and the refresh token, and is not
  routed through the bridge transport.

## Credentials in logs

Every log line passes through `redact()`: refresh cookies, `arena-auth-prod-v1`
chunks, `base64-…` sessions, JWTs, bearer headers and API-key-shaped strings
become `head…redacted`. Line counts and byte counts are preserved for
diagnostics; the secret is not.

A self-test (`magpie plugin action <lane> self-test`) checks the installation
offline and prints nothing sensitive, so it is safe to paste into a bug report.
`magpie plugin action <lane> diagnose` prints the *shape* of a failure
(status codes, content types) but never a body.

## Challenge pages and CAPTCHAs

The plugin never solves a challenge and never automates a browser. When a
site answers with a challenge page (Cloudflare, a login wall) instead of the
API, the request **fails closed**: the transport reports "the endpoint
answered with a web page" and no credential is sent again. A reCAPTCHA token
for the Arena lane comes only from the user's own browser, pushed through the
plugin action or the `recaptchaToken` option — the plugin never mints one.

## Doctor and diagnostics

`npx opencode-multiverse-auth doctor` is a safe pre-flight check: versions,
entry points, vault permissions, DNS/TLS reachability, stream parsers and
fallback models. It never prints, reads or rotates a credential, and it
never sends one — `--auth` only probes whether the auth endpoint demands a
credential. Paths that contain your username are masked unless `--verbose`
is given.

Structured diagnostics are **opt-in and disabled by default** (pass
`diagnostics: true` to the plugin). The sink records only provider,
operation, a random request id, status class, duration, retry count, cache
hit/miss, breaker state, stream completion and contract name. It can never
record a prompt, an answer, tool arguments, a credential, an email, a query
string or a file path — the allowlist drops every other field.

## The local capture server

Browser sign-in (2.4.0) runs through one shared loopback server
(`src/auth/capture-server.mjs`), used by both the OAuth callback and the
bookmarklet capture. Its properties, all tested:

| Property | Why |
| --- | --- |
| binds `127.0.0.1` only | binding `0.0.0.0` would expose the capture to the LAN |
| single use | a second request cannot replay a completed sign-in |
| unchanged on a stray request | a random tab hitting the port does not consume the attempt |
| refuses a non-loopback `Host` | blocks DNS rebinding, where a remote name points at 127.0.0.1 |
| `state` checked in constant time | a forged or stale callback cannot be exchanged |
| single-use random state per attempt | a captured URL cannot be replayed for another sign-in |
| per-request size limit (64 KiB) | a huge body cannot exhaust the process |
| response has no script, `x-frame-options: DENY`, `no-store` | nothing to run, nothing to embed, nothing cached |
| times out and closes the port | a forgotten attempt does not linger |
| always closed in a `finally` | cancel, timeout and error all release the port |
| never echoes the credential | the helper/callback pages never contain the captured value, and no log line does either |

The server serves only three routes: the helper page, the capture POST,
and the OAuth callback GET. It never proxies a request to another origin
and never forwards a credential header across origins.

## Browser sign-in and its honest limit

Browser sign-in uses your own browser session through that local loopback
server — no automation, no scraping, no CAPTCHA solving, no reading of the
browser's cookie store. The plugin never drives your browser; it only
waits for the credential you choose to hand it, and a challenge page
always fails closed (the attempt stops, nothing is retried with the
credential).

The limit is stated in the README and enforced by the code: if the
session cookie is `httpOnly`, browser JavaScript cannot read it, and the
plugin does not pretend otherwise. The strategy chain is OAuth/PKCE first
(if the provider publishes an authorize/token flow), then a
browser-readable token endpoint (Infinall's `POST /auth/refresh`, read
from a page on the provider's own origin by a bookmarklet), and finally a
precise instruction back to manual paste. Arena has neither an OAuth flow
nor a mint endpoint, so its browser path is disabled and the plugin routes
you to paste or email login.

A browser-captured credential is stored in the vault's `captured`
namespace (schema v2 — existing v1 stores migrate on next write, no
re-authentication), keyed by provider, and is a short-lived access token,
not the httpOnly refresh cookie: it cannot be rotated the way a pasted
cookie can, and the docs say so.

## Reporting

Open an issue at
**github.com/ali-shortcuts/opencode-multiverse-auth/issues** with the output of
the self-test and a redacted log. Do not paste a credential, a cookie, or a
session value into an issue — if you think one is required to explain a bug, it
is not, and the maintainers will ask for the shape instead.

**A lane stopped working after a site change?** Use the *protocol break*
template: include the doctor output, the name of the failing contract (the
test suite names it), and the redacted error. Never include a raw upstream
response — describe the shape that changed instead (for example: "the
model-catalogue reply now wraps the list in `data.models`").

**A security problem?** Do not file it publicly. Use GitHub's private
vulnerability reporting on the repository (Security → Report a
vulnerability). If that is unavailable, open an issue titled
`security: <short description>` with no details and no credential, and a
maintainer will contact you for the details privately.
