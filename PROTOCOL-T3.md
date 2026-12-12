# T3 Chat — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. The separate legacy CLI `--cookies` JSON-file path seeds only the isolated local browser; it is not an HTTP adapter or proof of a valid login. Current host option two is a masked own-site-cookie prompt where supported, with a local-helper fallback only when the host supplies no prompt value. T3's missing chat map means host cookie entry can open a session for observation but authorization remains `BROWSER_MAPPING_REQUIRED` and never connects or sends chat; browser-mode confirmation and legacy CLI cookie-file import remain blocked while the map is incomplete.

## Current browser evidence (2026-12-09)

The clean-browser review returned HTTP 429. Later research deliberately skipped this origin rather than retrying or bypassing rate/access controls. No real chat map, account/guest response or continuation is verified. Historical page text is not proof that current Google sign-in or models work. Do not substitute an API adapter or attempt a challenge solver.

## BLOCKED — exact live evidence required (2026-12-10)

No selector is proposed here. T3 Chat has no production map at all: composer, send, newChat, assistant, busy/done, error, and model picker are all absent. Live re-check 2026-12-10 18:31 Asia/Kabul: ONE guest page load of https://t3.chat/ (Playwright in this VM, fresh profile, no login, no Google click, no cookie) returned HTTP 429 again — BROWSER_RATE_LIMITED, stopped immediately, no retry, no second load, 0 sends. Access is still denied from this VM, so no DOM could be inspected. The lane is blocked until Windows supplies, in order:

- **B8 access + Terms/Privacy first:** a normal manual visit showing the document loads without 429 (no retry loop, no rotation, no bypass), plus a human review of Terms/Privacy (guest use permitted? sign-in required? Google offered?).
- **B1 composer:** structural path of every visible textarea, resolving the two-textarea ambiguity; the owner-reported `textarea#chat-input[aria-label="Message input"]` is a candidate only. No generic `textarea` default.
- **B2 send, B3 newChat:** structural paths and lifecycle (enabled/disabled states, settling behaviour).
- **B4 assistant, B5 busy/done, B6 error:** from an ALREADY completed response inspected read-only — final-answer element with 0/1/2-answer counts, terminal marker inside the answer (or "none observed"), and a reviewed error marker (or "none observed"). No raw chat text.
- **B7 model picker:** native `<select>` or custom trigger/menu, identity attribute, checked-state proof, disabled rows excluded.
- **B9 Google:** whether a Google option is actually offered in the reviewed guest UI. Until observed, `manualGoogleStatus("t3-chat")` stays "if-offered" (unobserved default, not proof of an offer). If not offered, it becomes "not-offered" and the Google path fails closed with BROWSER_GOOGLE_NOT_AVAILABLE. The plugin never clicks Google and never captures cookies/tokens.
- **B10 cookie entry:** the host's masked own-site-cookie prompt (or its local-helper fallback) accepts a valid t3.chat paste as step 1 when the chat map is missing, so the authenticated page can be observed. Authorization still returns `BROWSER_MAPPING_REQUIRED` and never connects or sends chat. Limits remain 64 KiB/100 cookies with fixed t3.chat domains and no Google cookies. The separate legacy CLI cookie-file flow remains refused before import while the map is missing; neither path can repair the map by itself.

Until B8 is resolved, B1–B7 cannot even be inspected. Until B1–B7 are supplied, no plugin turn, follow-up, cache test, or installed-host acceptance can be attempted for T3 Chat.

**Not a live-verified integration.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.md), [detailed mapping guide](docs/BROWSER-MAPPING.md), [browser evidence](docs/PUBLIC-UI-REVIEW.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).
