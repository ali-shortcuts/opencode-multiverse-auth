# Duck.ai — browser-only connection

The v5 HTTP/protocol adapter has been removed. No direct endpoint, key, cookie-paste or token-refresh integration is supported. The user may import their own Duck.ai cookie JSON into the isolated local browser through the browser-confirmation helper; this does not create an HTTP adapter or prove login validity.

## Observed evidence (2026-12-09)

- The public UI supports an editable `textarea[name="user-prompt"]`, an Ask submit button, an idle New Chat control and a `data-testid="model-picker-button"` menu trigger.
- The opened menu exposes `button[role="menuitemradio"]` options with model `data-testid`, `aria-checked` and disabled state. Discover only enabled visible options; other menu items such as trials are not model rows.
- Clean-browser run [48354418109](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48354418109) read **six selectable UI choices**, repeated discovery with the same identities, preserved the checked current choice without clicking an option, and exercised the observed idle New Chat control. The resulting composer was empty, user-message count zero and generation inactive. **No message was sent in this review.** These are website UI labels, not independent verification of underlying models or entitlement.
- The earlier guest run [48342687757](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48342687757) dispatched once and observed enabled Stop, but did **not** confirm the expected final reply within 45 seconds. That uncertain turn has not been retried.

## Implementation boundaries

The shared read-only `discoverUIModels` helper can inspect the reviewed picker independently of a complete chat map. It does **not** relax full connection confirmation or `discoverModels`, which still require a reviewed assistant/completion map. The Duck.ai controls in `scripts/review-duckai-ui.mjs` are research-only, not an invented full production mapping.

Custom radio selection now dismisses an already checked model without reactivating it. On continuation, `preserveCurrent` refuses a changed or unprovable selection rather than silently switching the website model. Tests cover two turns in the same synthetic tab, sending only the new turn, zero model clicks, and rejection of external model drift before another dispatch.

**Still not established:** a verified Duck.ai assistant-response selector/completion lifecycle, completed live runtime chat, two-turn continuation, Google login, imported-cookie acceptance or the user's installed Magpie flow. `liveChatVerified` remains false; do not describe the integration as ready.

Use guest access where the website permits it. Google must be performed manually where actually offered, never invented or forced. Never bypass restrictions, quotas or CAPTCHA. The no-dispatch CI research has its own opt-in and cannot fill/submit a prompt or switch to another model.

See [the per-site guide](docs/BROWSER-MAPPING.fa.md), [public UI evidence](docs/PUBLIC-UI-REVIEW.fa.md), [test record](docs/TESTING.md) and [installation/migration](README.md).
