# Duck.ai — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, API-key or token-refresh transport is supported. User-owned Duck.ai cookie text is a separate local-browser seeding method, never a website protocol/API integration: the host's masked prompt is used where supported, with a local-helper fallback otherwise. This does not create an HTTP adapter or prove login validity.

## Observed evidence (2026-12-09)

- The public UI supports an editable `textarea[name="user-prompt"]`, an Ask submit button, an idle New Chat control and a `data-testid="model-picker-button"` menu trigger.
- The opened menu exposes `button[role="menuitemradio"]` options with model `data-testid`, `aria-checked` and disabled state. Discover only enabled visible options; other menu items such as trials are not model rows.
- Clean-browser run [48354418109](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48354418109) read **six selectable UI choices**, repeated discovery with the same identities, preserved the checked current choice without clicking an option, and exercised the observed idle New Chat control. The resulting composer was empty, user-message count zero and generation inactive. **No message was sent in this review.** These are website UI labels, not independent verification of underlying models or entitlement.
- The earlier guest run [48342687757](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48342687757) dispatched once and observed enabled Stop, but did **not** confirm the expected final reply within 45 seconds. That uncertain turn has not been retried.

## Implementation boundaries

The shared read-only `discoverUIModels` helper can inspect the reviewed picker independently of a complete chat map. It does **not** relax full connection confirmation or `discoverModels`, which still require a reviewed assistant/completion map. The current production map combines reviewed controls and radio picker with the assistant selector derived from live DOM evidence (see "Live assistant evidence (2026-12-10)" below) and the role-based `p[role="alert"]` error selector. `done` is intentionally absent: completion is Stop detachment plus 300 ms text stability. This passes the offline mapping gate but is still not full live acceptance; `liveChatVerified` remains false and the selector's older-turn behavior is unverified.

Custom radio selection now dismisses an already checked model without reactivating it. On continuation, `preserveCurrent` refuses a changed or unprovable selection rather than silently switching the website model. Tests cover two turns in the same synthetic tab, sending only the new turn, zero model clicks, and rejection of external model drift before another dispatch.

**Still not established:** completed live runtime chat, two-turn continuation, Google login, imported-cookie acceptance or the user's installed Magpie flow. `liveChatVerified` remains false; do not describe the integration as ready.

## Two auth sections (2026-12-10)

- **Google — not offered, fails closed.** Duck.ai has no Continue with Google button. `authorize("google")` throws `BROWSER_GOOGLE_NOT_AVAILABLE` before any profile or browser launch, with a per-site message naming guest access and cookie paste as the real methods. It never falls back to guest or cookies, never clicks Google, and never captures Google cookies.
- **Cookie paste — explicit, site-only, map gate now passes.** The host offers `authorize("cookie-paste")`: provide your own `duck.ai` cookie through the masked host prompt where supported, or the empty local-helper fallback if the host supplies no prompt value (max 64 KiB, max 100 cookies, no Google cookies — `COOKIE_IMPORT_GOOGLE_NOT_ALLOWED` — no expired/duplicate/partitioned cookies, fresh profile, one mutation only). The reviewed chat map now passes `requireChatMapping`, so import/confirmation are not refused with `BROWSER_MAPPING_REQUIRED`; validation itself is unchanged. Imported-cookie acceptance is still unverified live. No automatic cookie capture from any browser is built.

## Verified user-message locator (2026-12-10)

Live DOM (Playwright, one completed guest chat): the user turn is `div[data-testid="user-message"][data-user-prompt="true"]`. The research scripts now use the verified `[data-testid="user-message"]` locator, and a zero count proves an empty user history. The observed hashed class is not pinned. This says nothing about the assistant turn, which is mapped separately below; `done` is intentionally absent and `error` is `p[role="alert"]`.

## Live assistant evidence (2026-12-10)

Owner DevTools on an ALREADY completed guest response (one turn, model GPT-6 Luna; Elements find "Hello! What would you like to work on?", 1 of 1):

- `h3[data-response-heading="active"]` — "Duck.ai said" (visually hidden heading; stable attribute).
- Sibling `div.lowRs8AJr4CRGAgaWAlx` (collapsed in the evidence — contents **unknown**, never guessed).
- `div.NqEKrz_7_m5WAEP0iQsi > div.IBx5GIRzX4uCP2RiGcHQ > div.Ev3dKFMTWJVQqppdyOo3 > div.P_VbgfSc1lfUKVx4fL38 > div[data-dark-theme]` (class cut off in the evidence — **unknown**) `> div.space-y-4.whitespace-normal… > p` (reply text).
- `div[data-message-actions="true"]` — action row (stable attribute).
- `form[data-chat-footer="true"]` — composer form (stable attribute).
- `div.MQia3ACWPen6rnvdhnil` (collapsed — contents **unknown**).

Applied selector: `h3[data-response-heading="active"] ~ div div.space-y-4.whitespace-normal` — anchored on the stable heading attribute plus stable Tailwind utilities. **No build-hashed class is pinned anywhere**: `lowRs8AJr4CRGAgaWAlx`, `NqEKrz_7_m5WAEP0iQsi`, `IBx5GIRzX4uCP2RiGcHQ`, `Ev3dKFMTWJVQqppdyOo3`, `P_VbgfSc1lfUKVx4fL38`, `FiWIqx2iP14IVKqQ2gf8`, `oAlVHwqPROPOzHV0Ivi2`, `mdf7OSVQjJReJd0mRUCv`, `euqpt1GULXCjy40V7MUd`, `MQia3ACWPen6rnvdhnil` all look build-hashed and may change on redeploy. The container (not the `<p>`) is the assistant element so a multi-paragraph answer stays one element. Residual risks: whether older turns keep `data-response-heading="active"` is unverified (one turn only), so multi-turn counting is not proven; a markup change fails closed, never silently misreads.

`done` stays undefined: no terminal marker was observed INSIDE the answer container, and `sendChat` only checks `done` as an answer descendant. `div[data-message-actions="true"]` and "Jump to latest response" are siblings/page-level corroborating markers, recorded here but not wired as `done`. Completion is Stop detach plus 300 ms text stability. `error` is role-based `p[role="alert"]` (seen in both stalled VM runs; its hashed class is not pinned; no alert was present in the completed chat).

This supplies the selector evidence only — one captured turn on the default model — not full site acceptance. Multi-turn counting, model-switch, a live error path, a live imported-cookie acceptance run, and owner-side Windows confirmation are still missing; `liveChatVerified` remains false.

## BLOCKED — exact live evidence required (2026-12-10, analysis only)

B1 has been supplied (see "Live assistant evidence (2026-12-10)" above).
B2 is an explicit "no done marker observed" record and B3 is the role-based
`p[role="alert"]` error marker. What remains blocked until Windows supplies
live runtime evidence is full acceptance: completed runtime chat, two-turn
continuation, model-switch, a live error path, imported-cookie acceptance,
and installed-host confirmation. The original per-item requirements were:

- **B1 assistant:** structural path, role, and state of the
  final-answer element; match counts for 0, 1, and 2 completed
  answers; proof it excludes user messages, reasoning, errors,
  and sidebar titles. No raw chat text. — SUPPLIED for one turn;
  0/1/2-turn match counts are still unproven.
- **B2 done:** terminal marker INSIDE the new assistant element,
  or an explicit "no done marker observed" record with the
  busy-only completion risk noted. — RECORDED as no done marker
  observed; completion is Stop detach plus 300 ms text stability.
- **B3 error:** reviewed visible site-error element, or an
  explicit "no error marker observed" record for the error
  states inspected. — SUPPLIED as role-based `p[role="alert"]`;
  a live error path is still unobserved.

Do not resend the OK / READY / PING scenarios; the PING dispatch count
is unknown.

Use guest access where the website permits it. Google must be performed manually where actually offered, never invented or forced. Never bypass restrictions, quotas or CAPTCHA. The no-dispatch CI research has its own opt-in and cannot fill/submit a prompt or switch to another model.

See [the per-site guide](docs/BROWSER-MAPPING.md), [public UI evidence](docs/PUBLIC-UI-REVIEW.md), [test record](docs/TESTING.md) and [installation/migration](README.md).

## Focused diagnostic update (2026-12-09)

[48366464268](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48366464268) was cancelled at the six-minute job limit without a final report. Its PING dispatch count is **unknown**, not zero; that scenario has not been resent. Atomic phase checkpoints (including before Send), bounded observation/cancellation and a separate preparation-only mode now exist.

Preparation-only [48368854688](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48368854688), job `148535179573`, confirmed the checked Mistral Small 4 option with **zero dispatches**, no active generation and four completed same-origin fetches with HTTP 200. This is not a completed chat or a diagnosis of the earlier stalled generation. Unlike catalogue-preservation research, this separately opted-in preparation review explicitly changes the UI model but never fills/sends a prompt.

The shared driver now confirms changed text-identity options from the trigger label and changed radio options by reopening the picker and requiring exactly one matching checked option. Ignored clicks or multiple checked rows fail before Send. Menu cleanup never sends Escape when neither the mapped options nor its expanded trigger are present, avoiding dismissal of unrelated gates.

The same preparation-only check passed again after the shared selection-confirmation fix: run [48370063669](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48370063669), job `148539554055`, confirmed Mistral Small 4 with zero dispatches. Build and package dry-run passed; installed-tarball CI smoke also passed on this code.
