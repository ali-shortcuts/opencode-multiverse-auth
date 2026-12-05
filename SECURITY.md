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

## Credentials in transit

- Every outbound request carries the same-origin guard: a request aimed at any
  origin other than the configured `apiBase` is refused with a structured
  error, so the plugin is never an open proxy.
- HTTPS is required; `http:` is allowed only for loopback, so a local
  development lane works without weakening the rule.
- `redirect: "error"` — a redirect can never move a request to another host
  with its headers attached.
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

## The local callback listener

`src/auth/callback-server.mjs` is built but **not wired into a sign-in** (see
below). Its properties, all tested:

| Property | Why |
| --- | --- |
| binds `127.0.0.1` only | binding `0.0.0.0` would expose the callback to the LAN |
| single use | a second request cannot replay a completed sign-in |
| unchanged on a stray request | a random tab hitting the port does not consume the attempt |
| refuses a non-loopback `Host` | blocks DNS rebinding, where a remote name points at 127.0.0.1 |
| `state` checked in constant time | a forged or stale callback cannot be exchanged |
| response has no script, `x-frame-options: DENY`, `no-store` | nothing to run, nothing to embed, nothing cached |
| times out and closes the port | a forgotten attempt does not linger |

## Why there is no browser sign-in yet

Both lanes currently start from a pasted cookie or `email:password`. PKCE and the
callback listener are implemented and tested, but **neither service publishes a
sanctioned connect flow** — no client registration, no accepted redirect URI, no
documented token endpoint.

Improvising one would mean asking the user to hand over a full browser session
to an unregistered client. That is a worse posture than the cookie paste the
plugin already supports, and it is not a decision a plugin should make on a
user's behalf. The primitives exist so that the day either service offers a
connect path, the implementation is correct rather than improvised.

## Reporting

Open an issue at
**github.com/ali-shortcuts/opencode-multiverse-auth/issues** with the output of
the self-test and a redacted log. Do not paste a credential, a cookie, or a
session value into an issue — if you think one is required to explain a bug, it
is not, and the maintainers will ask for the shape instead.
