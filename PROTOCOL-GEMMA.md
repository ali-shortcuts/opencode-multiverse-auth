# Gemma AI — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API key, pasted token or token-refresh integration is supported. Host option two is an own-site cookie paste through the host's masked prompt where supported, with a nonce-protected local-helper fallback if the host supplies no prompt value. The separate legacy CLI `--cookies` JSON-file path seeds only the isolated local browser; it is not a protocol/API integration or proof of login. A complete chat map alone does not establish login or live acceptance; cookie-entry acceptance remains unverified.

## Current browser evidence (2026-12-09)

The final-answer selector was narrowed to `.chat-markdown.bg-transparent.text-foreground`: the broader class also matched a reasoning panel and correctly caused an ambiguity failure. The new DONE scenario in [run 48361249310](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48361249310), job `148508086405`, then completed **two real BrowserRuntime turns** on the existing UI-selected guest model: exact expected replies, same tab, same conversation ID, exactly two dispatches, and a cached repeat with no third dispatch. Ten non-Upgrade UI choices were discovered.

Known gaps, 2026-12-10 (proposed, not live-verified): no `done`
selector and no `error` selector are mapped for Gemma. Completion
currently depends entirely on the Stop button being observed and
then disappearing, plus 300 ms text stability. See
GEMMA-COMPLETION.md, BLOCKED B1 and B2, for the exact live DOM
evidence needed from Windows before either selector may be added.

## Live guest evidence, 2026-12-10 (Playwright, this VM, guest only)

- HTTP 200, no gate, no CAPTCHA. Two sends total. Turn 1 on the default
  model (Gemma 4 26B) completed with the exact reply "OK", about 2 s
  after Send; the site's own UI endpoint `POST /api/chat/guest` was
  observed in network traffic (read-only observation, never replayed by
  the plugin, which stays browser-only). Assistant selector
  `.chat-markdown.bg-transparent.text-foreground` confirmed again;
  reasoning is a separate `.chat-markdown` inside the Thinking panel.
- Submit is flaky until the app hydrates: the first Send click did NOT
  submit (no chat created, "No chats yet" on reload). Typing must wait
  for a ~10 s settle after load; `fill()` leaves Send disabled, only
  real key events enable it. Never resend blindly after an uncertain
  click — verify submission first (composer cleared, prompt visible).
- Google: no Google button/link on the guest page itself; the visible
  "Login" button opens a "Sign in to Gemma AI" dialog containing a
  visible "Continue with Google" button (never clicked).
  `manualGoogleStatus("gemma")` stays `"if-offered"` — manual click only.
- Every load throws one uncaught `ReferenceError: e is not defined`
  (inline script, `chat:2:2254`), yet the app works after hydration.
  No failed requests, no error element observed.
- NOT re-verified in this run: second turn in the same tab, model
  switch, error path, owner-side Windows confirmation. Those still rest
  on CI runs 48361249310 (two-turn + cache) and 48462454104 (alternate
  enabled model). The model menu did not open in the VM headless probes
  (0 menuitems), so the 23/10/13 catalogue from the earlier cloud run
  must never be hardcoded. `liveChatVerified` stays false.

- Acceptance round 2 (same day, Playwright, this VM, guest only, 2 sends)
  re-verified the two items above: second turn in the same tab AND a
  model switch — see "Live guest evidence, acceptance round 2" below.
  Still not re-verified: error path and owner-side Windows confirmation.
  `liveChatVerified` stays false.

## Live guest evidence, acceptance round 2 — 2026-12-10 (Playwright, this VM, guest only)

- HTTP 200, no gate, no CAPTCHA, no 429/403. Two sends total, both
  submitted on the FIRST Send click (real key events after a ~10 s
  settle; no re-click needed, no blind resend). Default model on load:
  Gemma 4 26B.
- Turn 1 on Gemma 4 26B completed with the exact reply "OK", ~3 s after
  Send; Stop (`button[aria-label="Stop"]`) present while busy, detached
  on completion; final text stable across two 1 s-apart polls.
- The model picker OPENED in the VM headless probe this time (23
  `[role="menuitem"]` items, twice: before turn 1 and after it) — the
  earlier "0 menuitems" result did not reproduce. No item carries
  `aria-disabled` or `aria-checked`: UPGRADE is text inside the item
  only, so the existing `:not(:has-text("Upgrade"))` filter is the only
  observed enabled-ness signal, and the trigger label is the only
  observed selection proof. Clicking GPT-5.4 Mini (first item, no
  UPGRADE tag) changed the trigger label to "GPT-5.4 Mini".
- Turn 2, SAME tab and conversation, on GPT-5.4 Mini: asked what single
  word had just been replied; exact reply "OK" in ~2 s — context
  carried across the model switch. Stop detached; no error text; no
  failed requests (statuses 200x90, 204x1). No done element observed;
  completion again Stop detach + text stability only.
- Open questions, NOT claims: only ONE `POST /api/chat/guest` response
  was observed across the two completed sends, so this run does NOT
  re-confirm "exactly two dispatches" — the second turn's dispatch path
  was not captured. Only ONE `.chat-markdown.bg-transparent.text-foreground`
  element was present after two turns, so do not assert one assistant
  element per turn. The 23-item catalogue still must never be hardcoded.
- Every load again threw one uncaught `ReferenceError: e is not defined`
  (inline script) yet the app worked after hydration.
  `liveChatVerified` stays false.

This reviewed map is now a production default, not just a research override. The local Gemma-shaped regression exercises that same default with a separate reasoning block to prevent regression. Google/cookie validity, installed Magpie behavior, quota/error variants and seven-site readiness remain unverified. An independent alternate-enabled-UI-model guest result is recorded below. All `liveChatVerified` flags remain false as the full-acceptance boundary; the observed guest flow is recorded separately.

**Guest flow observed, not full integration acceptance.** Use website Google sign-in manually only where actually offered, or guest access where permitted. Never bypass CAPTCHA, access gates, quota, payment or browser restrictions. Never silently resend an uncertain message or switch models to obtain a reply.

See the [current seven-site readiness summary](docs/READINESS.md), [detailed mapping guide](docs/BROWSER-MAPPING.md), [browser evidence](docs/PUBLIC-UI-REVIEW.md) and [tests](docs/TESTING.md). Installation/migration is documented in [README.md](README.md).

## Independent alternate-enabled-model guest result

Run [48462454104](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48462454104), job `148865963401`, commit `4ff0d2b`, tested a different enabled UI choice from the initial selection with a new ORCHID scenario. Ten enabled choices were observed; two exact runtime replies reused the same tab/ID, and completed cache returned without a third dispatch attempt. No uncertainty, fallback or automatic retry occurred. This is evidence of an alternate UI-model guest flow, not independent backend identity verification or Google/cookie/installed-host acceptance. All full-acceptance flags stay false. The completed scenario was not rerun.
