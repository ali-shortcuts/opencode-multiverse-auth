# Gemma AI — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. The optional own-site JSON cookie import seeds only the isolated local browser; it is not an HTTP adapter or proof of a valid login.

## Current browser evidence (2026-12-09)

The final-answer selector was narrowed to `.chat-markdown.bg-transparent.text-foreground`: the broader class also matched a reasoning panel and correctly caused an ambiguity failure. The new DONE scenario in [run 48361249310](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48361249310), job `148508086405`, then completed **two real BrowserRuntime turns** on the existing UI-selected guest model: exact expected replies, same tab, same conversation ID, exactly two dispatches, and a cached repeat with no third dispatch. Ten non-Upgrade UI choices were discovered.

This reviewed map is now a production default, not just a research override. The local Gemma-shaped regression exercises that same default with a separate reasoning block to prevent regression. Google/cookie validity, a second model, installed Magpie behavior, quota/error variants and seven-site readiness remain unverified. All `liveChatVerified` flags remain false as the full-acceptance boundary; the observed guest flow is recorded separately.

**Guest flow observed, not full integration acceptance.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.fa.md), [detailed mapping guide](docs/BROWSER-MAPPING.fa.md), [browser evidence](docs/PUBLIC-UI-REVIEW.fa.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).
