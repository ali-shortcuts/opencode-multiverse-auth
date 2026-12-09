# G4F Chat — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. The optional own-site JSON cookie import seeds only the isolated local browser; it is not an HTTP adapter or proof of a valid login.

## Current browser evidence (2026-12-09)

The native UI catalogue is readable (118 deduplicated identities in the latest READY review). The source-reviewed default chat map is still not live accepted. In the new runtime flow, New Chat was blocked by pointer interception: an iframe/overlay covered controls that appeared visible/enabled. Zero messages were dispatched in that flow. The plugin must not remove that layer, accept terms or force clicks. Resolve website access manually in normal use. Full replies and same-tab continuation remain unverified.

**Not a live-verified integration.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.fa.md), [detailed mapping guide](docs/BROWSER-MAPPING.fa.md), [browser evidence](docs/PUBLIC-UI-REVIEW.fa.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).
