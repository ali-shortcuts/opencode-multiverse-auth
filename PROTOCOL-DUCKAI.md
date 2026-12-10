# Duck.ai — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, key, cookie-paste or token-refresh integration is supported. The user may import their own Duck.ai cookie JSON into the isolated local browser through the browser-confirmation helper; this does not create an HTTP adapter or prove login validity.

## Observed evidence (2026-12-09)

- The public UI supports an editable `textarea[name="user-prompt"]`, an Ask submit button, an idle New Chat control and a `data-testid="model-picker-button"` menu trigger.
- The opened menu exposes `button[role="menuitemradio"]` options with model `data-testid`, `aria-checked` and disabled state. Discover only enabled visible options; other menu items such as trials are not model rows.
- Clean-browser run [48354418109](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48354418109) read **six selectable UI choices**, repeated discovery with the same identities, preserved the checked current choice without clicking an option, and exercised the observed idle New Chat control. The resulting composer was empty, user-message count zero and generation inactive. **No message was sent in this review.** These are website UI labels, not independent verification of underlying models or entitlement.
- The earlier guest run [48342687757](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48342687757) dispatched once and observed enabled Stop, but did **not** confirm the expected final reply within 45 seconds. That uncertain turn has not been retried.

## Implementation boundaries

The shared read-only `discoverUIModels` helper can inspect the reviewed picker independently of a complete chat map. It does **not** relax full connection confirmation or `discoverModels`, which still require a reviewed assistant/completion map. The reviewed controls and radio picker are now partial production defaults, shared by `scripts/review-duckai-ui.mjs`. There is still no production assistant/done/error selector: this is not a complete executable chat map.

Custom radio selection now dismisses an already checked model without reactivating it. On continuation, `preserveCurrent` refuses a changed or unprovable selection rather than silently switching the website model. Tests cover two turns in the same synthetic tab, sending only the new turn, zero model clicks, and rejection of external model drift before another dispatch.

**Still not established:** a verified Duck.ai assistant-response selector/completion lifecycle, completed live runtime chat, two-turn continuation, Google login, imported-cookie acceptance or the user's installed Magpie flow. `liveChatVerified` remains false; do not describe the integration as ready.

## Two auth sections (2026-12-10)

- **Google — not offered, fails closed.** Duck.ai has no Continue with Google button. `authorize("google")` throws `BROWSER_GOOGLE_NOT_AVAILABLE` before any profile or browser launch, with a per-site message naming guest access and cookie paste as the real methods. It never falls back to guest or cookies, never clicks Google, and never captures Google cookies.
- **Cookie paste — explicit, site-only, gated on the map.** The host offers `authorize("cookie-paste")`: the owner pastes their own `duck.ai` JSON export into an empty local field (max 64 KiB, max 100 cookies, no Google cookies — `COOKIE_IMPORT_GOOGLE_NOT_ALLOWED` — no expired/duplicate/partitioned cookies, fresh profile, one mutation only). While the chat map is missing its assistant selector, the field is disabled and import/confirmation return `BROWSER_MAPPING_REQUIRED` before any launch; cookies cannot repair the missing map. No automatic cookie capture from any browser is built.

## Verified user-message locator (2026-12-10)

Live DOM (Playwright, one completed guest chat): the user turn is `div[data-testid="user-message"][data-user-prompt="true"]`. The research scripts now use the verified `[data-testid="user-message"]` locator, and a zero count proves an empty user history. The observed hashed class is not pinned. This says nothing about the assistant turn: `assistant`/`done`/`error` remain unmapped.

## BLOCKED — exact live evidence required (2026-12-10, analysis only)

No assistant / done / error selector is proposed here. The lane is
blocked until Windows supplies, from an ALREADY completed response
inspected read-only (see duck/DUCK-COMPLETION.md section 6):

- **B1 assistant:** structural path, role, and state of the
  final-answer element; match counts for 0, 1, and 2 completed
  answers; proof it excludes user messages, reasoning, errors,
  and sidebar titles. No raw chat text.
- **B2 done:** terminal marker INSIDE the new assistant element,
  or an explicit "no done marker observed" record with the
  busy-only completion risk noted.
- **B3 error:** reviewed visible site-error element, or an
  explicit "no error marker observed" record for the error
  states inspected.

Until B1 is supplied, no plugin turn, follow-up, cache test, or
installed-host acceptance can be attempted for Duck.ai. Do not
resend the OK / READY / PING scenarios; the PING dispatch count
is unknown.

Use guest access where the website permits it. Google must be performed manually where actually offered, never invented or forced. Never bypass restrictions, quotas or CAPTCHA. The no-dispatch CI research has its own opt-in and cannot fill/submit a prompt or switch to another model.

See [the per-site guide](docs/BROWSER-MAPPING.md), [public UI evidence](docs/PUBLIC-UI-REVIEW.md), [test record](docs/TESTING.md) and [installation/migration](README.md).

## Focused diagnostic update (2026-12-09)

[48366464268](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48366464268) was cancelled at the six-minute job limit without a final report. Its PING dispatch count is **unknown**, not zero; that scenario has not been resent. Atomic phase checkpoints (including before Send), bounded observation/cancellation and a separate preparation-only mode now exist.

Preparation-only [48368854688](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48368854688), job `148535179573`, confirmed the checked Mistral Small 4 option with **zero dispatches**, no active generation and four completed same-origin fetches with HTTP 200. This is not a completed chat or a diagnosis of the earlier stalled generation. Unlike catalogue-preservation research, this separately opted-in preparation review explicitly changes the UI model but never fills/sends a prompt.

The shared driver now confirms changed text-identity options from the trigger label and changed radio options by reopening the picker and requiring exactly one matching checked option. Ignored clicks or multiple checked rows fail before Send. Menu cleanup never sends Escape when neither the mapped options nor its expanded trigger are present, avoiding dismissal of unrelated gates.

The same preparation-only check passed again after the shared selection-confirmation fix: run [48370063669](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48370063669), job `148539554055`, confirmed Mistral Small 4 with zero dispatches. Build and package dry-run passed; installed-tarball CI smoke also passed on this code.
