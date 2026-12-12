# Browser-only diagnostics (v6)

The v5 direct HTTP/API transports and cookie-capture sign-in are removed. Old instructions to paste tokens, supply API bases or replay private protocols do not apply.

## “not an oauth method”

The old browser-only handoff adapters returned `type: anonymous` without an authorize function. The v6 registrations use valid host `oauth` browser flows with authorize/callback. This resolves that registration defect in code and mocked host tests. If the installed host still shows the old methods/providers, replace its installed plugin package, restart it, remove obsolete saved provider registrations and reconnect. Editing a checkout does not update a previously installed package automatically. Do not delete unrelated providers such as AWS Quick.

## Browser setup

Run:

```sh
node bin/opencode-multiverse-auth.mjs doctor --json
```

Doctor is offline and does not read a profile or test an upstream API. Exit 1 is expected while mappings are incomplete. Duck.ai and Gemma currently pass the structural `requireChatMapping` check; five default maps remain incomplete (G4F, AskAI, T3, Infinall and Arena). Duck.ai's assistant/error selectors are based on narrow DOM evidence, not full runtime acceptance. All seven `liveChatVerified` flags remain false. Gemma has recorded guest two-turn/cache evidence including an alternate enabled UI model, not full account/cookie/installed-host acceptance. A present map is not a live access test. See the [current per-site audit](docs/SEVEN-SITE-COMPLETION-AUDIT.md).

| Diagnostic | Meaning / next step |
|---|---|
| `BROWSER_MAPPING_REQUIRED` | Complete the site's reviewed UI selector map using the mapping guide; setup-only browser launch is not a connected session. Do not add an API fallback. |
| `BROWSER_ACCESS_DENIED` | The document returned HTTP 403 during a plugin-initiated browser navigation. Stop; no bypass or automatic retry. This does not identify a specific CDN or Google failure. |
| `BROWSER_RATE_LIMITED` | The document returned HTTP 429. Wait for normal access to be restored; no reload loop, profile rotation or automatic retry. |
| `BROWSER_SITE_UNAVAILABLE` | The document returned another HTTP error, such as 404/5xx. This is not proof of a bad plugin installation. |
| `BROWSER_NAVIGATION_FAILED` / `BROWSER_NAVIGATION_TIMEOUT` | Browser navigation failed, timed out or produced no usable document response. No raw browser error, private URL or response body is exposed. |
| `BROWSER_LAUNCH_FAILED` | Install desktop Chrome/Edge, use a graphical local session, check channel/executable path, close conflicting profile users. |
| `BROWSER_LOGIN_REQUIRED` | Use the site's manual Google sign-in where offered or guest consent where supported; alternatively select the explicit **Paste own site cookies** host method and supply only your own selected-site cookie. Never paste cookie values into chat or unrelated host/config fields. |
| `BROWSER_LAYOUT_CHANGED` | A mapped control is absent or ambiguous. Review selectors in the current UI. |
| `BROWSER_CHAT_NOT_EMPTY` | New Chat did not clear old answers. Stop rather than mixing history. |
| `BROWSER_CATALOGUE_UNAVAILABLE` / `AMBIGUOUS` | No reviewed picker, no usable enabled-only list, or ambiguous UI identities. No synthetic current-model placeholder is advertised. Review the map. |
| `BROWSER_MODEL_UNAVAILABLE` | Selected UI model disappeared/changed, or selection could not be confirmed from reviewed DOM state. No substitute or forced selection was made. |
| `BROWSER_CONTROL_OBSTRUCTED` | Playwright observed pointer interception. Resolve the website normally; no forced click, unknown-overlay Escape or frame bypass is used. |
| `BROWSER_CONVERSATION_CONFLICT` | History or model no longer matches, including custom model drift after input. No hidden reselection or dispatch. |
| `BROWSER_TURN_UNCERTAIN` | A prior potentially submitted request has no confirmed outcome. It is blocked from silent replay, even with a replacement host key. |
| `BROWSER_SEND_DISABLED` | Finish consent/login, check site quota/plan manually. No extra Send was issued. |
| `BROWSER_SITE_ERROR` | A mapped error element is visible. Inspect the website yourself; no raw page/account data is logged. |
| `BROWSER_RESPONSE_TIMEOUT` | Completion was not confirmed; do not blindly retry a turn that may already have been submitted/billed. |
| `BROWSER_AMBIGUOUS_RESPONSE` | Multiple responses, e.g. compare/battle mode. Use a properly mapped single-model text mode. |
| `BROWSER_UNSUPPORTED_PARAMETER` / `TEXT_ONLY` | Omit API-only parameters, tools and attachments. The bridge is text-only. |
| `BROWSER_ONLY_POLICY` | Unsupported transport/configuration/request option. Only fixed-site browser UI is allowed. |

Google may refuse an automation-controlled browser. The plugin does not bypass that refusal. Duck.ai must not be forced into invented Google OAuth. The browser-mode confirmation page is not Google's callback and contains no credential form; the separate cookie-entry method accepts only the owner's selected-site cookie through the masked prompt or local-helper fallback.

See [mapping guide](docs/BROWSER-MAPPING.md), [test evidence](docs/TESTING.md), [README](README.md) and [security model](SECURITY.md). The recorded direct sandbox browser navigation to all seven sites failed with `net::ERR_CONNECTION_CLOSED`; local synthetic Chromium tests passed. These are different kinds of evidence.

## External access is not an installation failure

A site returning 403/429, Cloudflare/CloudFront, a login gate or an obstructing overlay does not establish a bad package installation. Preserve mapping/access refusal; do not add guessed selectors, retry rate limits, force consent, rotate profiles or call a backend endpoint. The latest audit separates independently recorded evidence from owner-reported probes and states what has not been retested. Cookie parsing/import alone is not proof of an authenticated usable session.

Installation/replacement and normal restart steps are in [INSTALL-MAGPIE.md](docs/INSTALL-MAGPIE.md). Package import/MCP tests are not installed Magpie acceptance. Runtime memory-only conversation IDs/cache are not restored by a restart, and restarting never authorizes replay of an uncertain website turn.

## Browser document status, not endpoint probing

The runtime observes only the status of the document returned by its own browser navigation to a fixed site root. It does not fetch a backend route, read response bodies/headers, diagnose a CDN from status alone or retry access failures. Initial browser setup, a new catalogue tab, a new conversation tab and post-import navigation share this guard. A failed page retains a bounded in-memory code so reading the same chat-shaped error DOM again cannot advertise models without another request. No private URL is retained by that guard.

Cookie import can already have mutated the fresh browser before a document error occurs. The helper explains only the bounded access code, refuses connection/second-file mutation and requires cancellation; a new explicit setup is appropriate only after normal website access is restored, never as quota evasion. A successful document status is not proof of login or usable chat. This guard does not inspect arbitrary later manual/SPA navigations or classify a challenge delivered with HTTP 200; existing origin/DOM/mapping/obstruction checks remain required.
