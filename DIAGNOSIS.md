# Browser-only diagnostics (v6)

The v5 direct HTTP/API transports and cookie-capture sign-in are removed. Old instructions to paste tokens, supply API bases or replay private protocols do not apply.

## “not an oauth method”

The old browser-only handoff adapters returned `type: anonymous` without an authorize function. The v6 registrations use valid host `oauth` browser flows with authorize/callback. This resolves that registration defect in code and mocked host tests. If the installed host still shows the old methods/providers, replace its installed plugin package, restart it, remove obsolete saved provider registrations and reconnect. Editing a checkout does not update a previously installed package automatically. Do not delete unrelated providers such as AWS Quick.

## Browser setup

Run:

```sh
node bin/opencode-multiverse-auth.mjs doctor --json
```

Doctor is offline and does not read a profile or test an upstream API. Exit 1 is expected while mappings are incomplete. G4F has a source-reviewed map; six other sites require local DOM mapping. None is marked live-verified.

| Diagnostic | Meaning / next step |
|---|---|
| `BROWSER_MAPPING_REQUIRED` | Complete the site's UI selector map using the Persian mapping guide; do not add an API fallback. |
| `BROWSER_LAUNCH_FAILED` | Install desktop Chrome/Edge, use a graphical local session, check channel/executable path, close conflicting profile users. |
| `BROWSER_LOGIN_REQUIRED` | Finish the website's Google sign-in where offered, or guest consent where supported. Never paste a cookie into the host. |
| `BROWSER_LAYOUT_CHANGED` | A mapped control is absent or ambiguous. Review selectors in the current UI. |
| `BROWSER_CHAT_NOT_EMPTY` | New Chat did not clear old answers. Stop rather than mixing history. |
| `BROWSER_CATALOGUE_UNAVAILABLE` / `AMBIGUOUS` | Picker did not expose a usable enabled-only unique list. Review mapping/provider mode. |
| `BROWSER_MODEL_UNAVAILABLE` | Selected UI model disappeared/changed. Refresh models; no substitute was selected. |
| `BROWSER_SEND_DISABLED` | Finish consent/login, check site quota/plan manually. No extra Send was issued. |
| `BROWSER_SITE_ERROR` | A mapped error element is visible. Inspect the website yourself; no raw page/account data is logged. |
| `BROWSER_RESPONSE_TIMEOUT` | Completion was not confirmed; do not blindly retry a turn that may already have been submitted/billed. |
| `BROWSER_AMBIGUOUS_RESPONSE` | Multiple responses, e.g. compare/battle mode. Use a properly mapped single-model text mode. |
| `BROWSER_UNSUPPORTED_PARAMETER` / `TEXT_ONLY` | Omit API-only parameters, tools and attachments. The bridge is text-only. |
| `BROWSER_ONLY_POLICY` | Unsupported transport/configuration/request option. Only fixed-site browser UI is allowed. |

Google may refuse an automation-controlled browser. The plugin does not bypass that refusal. Duck.ai must not be forced into invented Google OAuth. The local confirmation page is not Google's callback and contains no credential form.

See [mapping guide](docs/BROWSER-MAPPING.fa.md), [test evidence](docs/TESTING.md), [README](README.md) and [security model](SECURITY.md). The recorded direct sandbox browser navigation to all seven sites failed with `net::ERR_CONNECTION_CLOSED`; local synthetic Chromium tests passed. These are different kinds of evidence.
