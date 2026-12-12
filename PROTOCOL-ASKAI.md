# AskAI.free — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. Host option two is an own-site cookie paste through the host's masked prompt where supported, with a nonce-protected local-helper fallback if the host supplies no prompt value. The separate legacy CLI `--cookies` JSON-file path seeds only the isolated local browser; it is not a protocol/API integration or proof of login. Because AskAI's chat map is incomplete, host cookie entry only opens a session for observation and never authorizes chat.

## Current browser evidence (2026-12-10)

Live guest DOM re-checked 2026-12-10 (Playwright, guest only, no login/trial/cookie, 0 sends) on https://askai.free/ and https://askai.free/ai-chat: HTTP 200, no CAPTCHA, body class "landing". #messageInput, #sendButton and #newChatButton are all absent (count 0 on both pages) and were removed from the map. The only textarea is the landing hero form (textarea#heroTextarea in form#heroForm, GET /chatgpt-4o), not a chat composer. No model picker exists for guests. A seven-day trial offer, Sign in with E-mail and a hidden "Sign In with Google" link (a.btn.btn-google, href /auth/google, inside the login modal) are present in the DOM; none was activated or clicked. A complete reply, selectable session models and continuation were not established. The /ai-chat public link alone was not a usable integration; no API route may be substituted.

An earlier attempt (run 48359168225) had once reached a chat-shaped UI with those three IDs after a form attempt; the 2026-12-10 re-check supersedes it — the IDs no longer exist on the live guest pages.

**Not a live-verified integration.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.md), [detailed mapping guide](docs/BROWSER-MAPPING.md), [browser evidence](docs/PUBLIC-UI-REVIEW.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).

No selector map is retained for AskAI.free. No assistant, busy/done, error or model-picker selector is invented; requireChatMapping refuses confirmation/model discovery/chat with the exact missing keys (composer, send, newChat, assistant, busy or done). Trial/login controls are not activated by this change.
