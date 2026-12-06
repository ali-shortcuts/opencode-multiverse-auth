# Changelog

All notable changes to this project are documented here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- Account identity no longer depends on a 32-bit FNV-1a hash. Account,
  transport, cache and circuit-breaker state are now keyed by a SHA-256
  digest of the canonicalised credential plus the provider id
  (`credentialIdentity()`). Two different credentials can no longer share
  one account context through a hash collision. The vault is untouched —
  its keys already used the same scheme — so stored rotated tokens keep
  working with no migration.
- All outward-facing errors now pass through `safeErrorMessage()`, which
  redacts JWTs, Bearer tokens, refresh tokens, Arena session cookies and
  credentials in URLs before a message can reach a log line or an HTTP
  response. The logger also redacts URL userinfo and `email:password`
  pairs.
- Every credential-bearing upstream request now uses a manual redirect
  policy: same-origin only, at most 3 hops, no HTTPS-to-HTTP downgrade,
  loop detection, and no credential header ever forwarded cross-origin.
- Stream parsers are bounded (1 MiB total buffer, 256 KiB per line,
  120 s idle timeout) and respect `AbortSignal` immediately; a cancelled
  stream can no longer be delivered as a complete answer.
- The text-based tool bridge validates model output as untrusted input:
  only declared tools, `tool_choice` none/auto/required/named semantics,
  at most 16 calls per turn, a 64 KiB argument cap, duplicate calls
  deduped, and a tool payload buried in prose is never executed.

### Added

- Two-mode sign-in (2.4.0). **Mode A — browser sign-in (default):** the
  plugin starts a loopback capture server on `127.0.0.1` (random port,
  single-use state), opens the system browser to the provider's own login
  page, and receives the credential through the local loopback — no
  copy-paste, no browser automation, no scraping, no CAPTCHA solving.
  **Mode B — manual paste (fallback):** the existing form (bare cookie,
  `Cookie:` header, `credential.json`) keeps working, and now also works
  non-interactively from `MAGPIE_MULTIVERSE_<PROVIDER>_CREDENTIAL` or
  `..._CREDENTIAL_FILE` for headless/CI use. The strategy chain is
  browser-oauth (PKCE, feature-detected only) → browser-capture → manual
  paste, declared per adapter; the orchestrator (`src/auth/orchestrator.mjs`)
  is a finite state machine (idle → selecting → launching →
  awaiting-capture → validating → persisting → ready, plus fallback /
  challenge / timeout / cancelled / error), idempotent and cancellable via
  `AbortSignal`. All input shapes go through one normalizer and one
  validation probe; a challenge page always fails closed.
- Browser sign-in is honestly limited, and the code enforces it: Infinall
  captures a short-lived access token minted by the site's own
  `POST /auth/refresh` (read by a bookmarklet from a page on
  `app.infinall.ai` — the httpOnly `refresh_token` cookie is never read);
  Arena has no browser path (httpOnly session cookie, no mint endpoint)
  and the plugin routes you to paste or email login instead of pretending
  a capture will arrive. Live browser sign-in is not verifiable from a
  headless VM — it needs a real browser and a real account.
- Vault schema v2 with a `captured` namespace for browser-captured
  credentials (per provider, cap 16). Existing v1 stores migrate on next
  write with entries preserved, so no one is forced to re-authenticate —
  the storage change is compatible, which is why this is 2.4.0 and not
  3.0.0.
- `src/auth/host.mjs`: the host-facing surface — `browserAuthorize`
  (the host opens the URL, the callback awaits the attempt) and the
  `browser-sign-in` / `sign-in-status` provider actions.
- Structured, opt-in diagnostics (`src/core/diagnostics.mjs`): a
  disabled-by-default event sink recording only provider, operation,
  request id, status class, duration, retry count, cache hit/miss,
  breaker state, stream completion and contract name. Prompts, answers,
  tool arguments, credentials, emails, query strings and paths are
  dropped by the allowlist, never stored.
- Sanitised protocol contract fixtures (`test/fixtures/`) with a
  contract test that names the failed contract when a site changes a
  shape. Fixtures never prove live compatibility; "last verified" is
  only ever updated by a maintainer run against the live service.
- `// @ts-check` JSDoc type checking (`npm run typecheck`) with typedefs
  for the adapter, account, credential, stream-event, tool-call and
  provider-config shapes.
- `CHANGELOG.md`, `CONTRIBUTING.md`, issue and pull-request templates,
  a tag-based release workflow with npm provenance and an SBOM step,
  CodeQL for JavaScript, and a dependency-review workflow.

### Fixed

- `test/quota.test.mjs`: the two "reset time" assertions read local time
  with UTC accessors, so they failed in any timezone that is not UTC.
  They now use local-time accessors and pass in UTC, Asia/Kabul,
  America/New_York and Pacific/Kiritimati.
- The runtime version no longer drifts from the package version: the
  User-Agent, banner and doctor output all read the single source in
  `src/core/version.mjs` (package.json at runtime). A test fails if the
  two ever disagree again.
- Tool-call ids are now `crypto.randomUUID()` instead of
  `Date.now()`-based, so two turns in the same millisecond cannot
  collide.

## [2.2.0] - 2026-12-05

- Arena lane (direct `arena.ai` calls, `arena-direct` model) and Infinall
  lane (`claude-opus-5-5`) in one package.
- Sign-in by `email:password` or a pasted `arena-auth-prod-v1` cookie
  (any format, including the chunked `.0`/`.1` split); Infinall by a
  pasted `refresh_token` cookie.
- reCAPTCHA tokens are pushed from the user's browser through a plugin
  action; the plugin never solves a challenge.
- Per-account isolation, a rotated-token vault (0600 in a 0700
  directory), quota classification with 429 mapping, and a text-based
  tool bridge.
- Protocol notes last verified 2026-12-05 (PROTOCOL-ARENA.md,
  PROTOCOL-INFINALL.md).

[Unreleased]: https://github.com/ali-shortcuts/opencode-multiverse-auth/compare/v2.2.0...HEAD
[2.2.0]: https://github.com/ali-shortcuts/opencode-multiverse-auth/releases/tag/v2.2.0
