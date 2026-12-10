# AskAI.free — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. The optional own-site JSON cookie import seeds only the isolated local browser; it is not an HTTP adapter or proof of a valid login.

## Current browser evidence (2026-12-09)

One new attempt through the observed Ask AI form reached a chat-shaped UI with #messageInput, #newChatButton and #sendButton. A seven-day trial offer and Sign in with E-mail were visible. Neither trial nor sign-in was activated. A complete reply, selectable session models and continuation were not established. The /ai-chat public link alone was not a usable integration; no API route may be substituted.

**Not a live-verified integration.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.md), [detailed mapping guide](docs/BROWSER-MAPPING.md), [browser evidence](docs/PUBLIC-UI-REVIEW.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).

The three observed controls are retained as partial production defaults only. No assistant, busy/done, error or model-picker selector is invented; requireChatMapping still refuses confirmation/model discovery/chat, whether or not the public composer appears editable. Trial/login controls are not activated by this change.
