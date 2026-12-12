# G4F Chat — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. The separate legacy CLI `--cookies` JSON-file path seeds only the isolated local browser; it is not an HTTP adapter or proof of a valid login. Current host option two is a masked own-site-cookie prompt where supported, with a local-helper fallback only when the host supplies no prompt value. Because G4F has no safe assistant selector, cookie entry can open a session for observation but authorization remains `BROWSER_MAPPING_REQUIRED` and never connects or sends chat; browser-mode confirmation and the legacy CLI cookie-file import remain blocked while the map is incomplete.

## Current browser evidence (2026-12-09)

The native UI catalogue is readable (118 deduplicated identities in the latest READY review). The current default map covers composer, Send, New Chat, busy and the native model selector, but no safe assistant selector; the offline `requireChatMapping` check therefore fails. The previously proposed assistant selector was removed after live DOM disproved it. In a separate runtime flow, New Chat was blocked by pointer interception: an iframe/overlay covered controls that appeared visible/enabled. Zero messages were dispatched in that flow. The plugin must not remove that layer, accept terms or force clicks. Resolve website access manually in normal use. Full replies and same-tab continuation remain unverified.

**Not a live-verified integration.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.md), [detailed mapping guide](docs/BROWSER-MAPPING.md), [browser evidence](docs/PUBLIC-UI-REVIEW.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).
