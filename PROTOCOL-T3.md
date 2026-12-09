# T3 Chat — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. The optional own-site JSON cookie import seeds only the isolated local browser; it is not an HTTP adapter or proof of a valid login.

## Current browser evidence (2026-12-09)

The clean-browser review returned HTTP 429. Later research deliberately skipped this origin rather than retrying or bypassing rate/access controls. No real chat map, account/guest response or continuation is verified. Historical page text is not proof that current Google sign-in or models work. Do not substitute an API adapter or attempt a challenge solver.

**Not a live-verified integration.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.fa.md), [detailed mapping guide](docs/BROWSER-MAPPING.fa.md), [browser evidence](docs/PUBLIC-UI-REVIEW.fa.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).
