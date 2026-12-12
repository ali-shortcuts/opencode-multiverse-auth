# Infinall — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. Host option two is an own-site cookie paste through the host's masked prompt where supported, with a nonce-protected local-helper fallback if the host supplies no prompt value. The separate legacy CLI `--cookies` JSON-file path seeds only the isolated local browser; it is not a protocol/API integration or proof of login. Because Infinall's chat map is incomplete, host cookie entry only opens a session for observation and never authorizes chat.

## Current browser evidence (2026-12-09)

The live public UI showed one email field and Continue with email; no chat composer or Google control was observed in that state. An older page-text claim about Google is not current browser evidence. Do not automate email/password login or promise Google where absent. An owner session is needed to inspect the actual chat UI; no account was created or credential collected. Both browser and explicit own-site-cookie import methods exist, but neither proves acceptance.

**Not a live-verified integration.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.md), [detailed mapping guide](docs/BROWSER-MAPPING.md), [browser evidence](docs/PUBLIC-UI-REVIEW.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).
