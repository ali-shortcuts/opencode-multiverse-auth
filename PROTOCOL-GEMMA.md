# Gemma AI — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. The optional own-site JSON cookie import seeds only the isolated local browser; it is not an HTTP adapter or proof of a valid login.

## Current browser evidence (2026-12-09)

The final-answer selector was narrowed to `.chat-markdown.bg-transparent.text-foreground`: the broader class also matched a reasoning panel and correctly caused an ambiguity failure. The new DONE scenario in [run 48361249310](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48361249310), job `148508086405`, then completed **two real BrowserRuntime turns** on the existing UI-selected guest model: exact expected replies, same tab, same conversation ID, exactly two dispatches, and a cached repeat with no third dispatch. Ten non-Upgrade UI choices were discovered.

Known gaps, 2026-12-10 (proposed, not live-verified): no `done`
selector and no `error` selector are mapped for Gemma. Completion
currently depends entirely on the Stop button being observed and
then disappearing, plus 300 ms text stability. See
GEMMA-COMPLETION.md, BLOCKED B1 and B2, for the exact live DOM
evidence needed from the Mac before either selector may be added.

This reviewed map is now a production default, not just a research override. The local Gemma-shaped regression exercises that same default with a separate reasoning block to prevent regression. Google/cookie validity, installed Magpie behavior, quota/error variants and seven-site readiness remain unverified. An independent alternate-enabled-UI-model guest result is recorded below. All `liveChatVerified` flags remain false as the full-acceptance boundary; the observed guest flow is recorded separately.

**Guest flow observed, not full integration acceptance.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.md), [detailed mapping guide](docs/BROWSER-MAPPING.md), [browser evidence](docs/PUBLIC-UI-REVIEW.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).

## Independent alternate-enabled-model guest result

Run [48462454104](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48462454104), job `148865963401`, commit `4ff0d2b`, tested a different enabled UI choice from the initial selection with a new ORCHID scenario. Ten enabled choices were observed; two exact runtime replies reused the same tab/ID, and completed cache returned without a third dispatch attempt. No uncertainty, fallback or automatic retry occurred. This is evidence of an alternate UI-model guest flow, not independent backend identity verification or Google/cookie/installed-host acceptance. All full-acceptance flags stay false. The completed scenario was not rerun.
