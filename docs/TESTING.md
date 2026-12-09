# Test evidence — 2026-12-09

## Scope

This test evidence was recorded in the repository checkout on the session's working branch. The major-version number is **6.0.1, unreleased test build**. The owner subsequently authorized finalizing/merging an installable test baseline, with live Magpie acceptance to follow. Merge is therefore no longer conditional on live acceptance for this test baseline. Source pushes, merge and an installable tarball do not establish live-site readiness or constitute npm publication; the incomplete site mappings below remain blockers to claiming seven working integrations.

The unit suite intentionally changed with the architecture: tests for the deleted official/API-key adapters, direct web-protocol replay, email/password auth and manual cookie capture were retired with those implementations. They were not run unchanged and declared passing. Independent core utility tests were retained; new browser-specific regression coverage was added. See CHANGELOG.md and the repository diff for the migration.

## Results actually obtained

| Check | Result | What it establishes |
|---|---|---|
| `npm run typecheck` | passed | TypeScript surfaces build/typecheck |
| `npm test` | **340 passed, 0 failed**, 29 test files | Unit, policy, host registration, confirmation security, profile path/config checks, retained core tests and unconditional CI security-audit regression |
| `npm run test:browser` with installed test Chromium | **24 passed, 0 failed** | Real browser against synthetic UI fixtures; see below |
| `npm run benchmark` | passed, 2,000 fixture models, one concurrent refresh | Registry utility sanity, not website speed |
| `node examples/smoke.mjs` | passed | Exactly seven providers, two `oauth` methods each, zero invented startup models; no browser launch |
| `npm pack`, separate temporary installation, `scripts/package-smoke.mjs <consumer-dir>` | passed | All five declared import entry points, declarations, seven providers and offline doctor load from the installed tarball, not just the checkout |
| `npm audit --audit-level=moderate` | 0 vulnerabilities reported, including dev dependencies | Registry audit result at execution time, not a complete security guarantee |
| `git diff --check` | passed | No whitespace errors |
| `doctor --json` | expected **exit 1** | Honest incomplete configuration: source-reviewed G4F mapping, six unmapped sites, all liveChatVerified=false |

The browser binary was obtained through an npm-distributed test Chromium package because this sandbox has no preinstalled graphical Chrome and its outbound network is restricted. Missing NSS/NSPR libraries were extracted from that same package into a temporary directory. The test run used `MULTIVERSE_TEST_CHROMIUM=/tmp/chromium` and a temporary `LD_LIBRARY_PATH`. No browser binary, extracted library, profile, dependency on the serverless Chromium package, HAR or trace was added to the release/lockfile. The production dependency remains `playwright-core` only. This headless test setup is **not** a production Google-login implementation.

On a normal development machine / CI:

```sh
npm ci
npm run typecheck
npm test
npx playwright-core install --with-deps chromium
npm run test:browser
```

`MULTIVERSE_TEST_CHROMIUM` can point tests at a suitable already installed executable. Production uses a **visible** local desktop browser and does not accept a headless/solver/stealth option.

## CI dependency-security check

The initial PR run's native `actions/dependency-review-action` failed because GitHub Dependency Graph was not enabled/supported for this repository, not because it reported a vulnerable dependency. The workflow now always installs the exact lockfile with scripts disabled and runs `npm audit --audit-level=moderate` against all npm dependencies. Audit/install failures are not ignored. A regression test checks that the audit is unconditional. The native dependency-diff action remains an additional, opt-in check when an administrator enables Dependency Graph and sets the repository variable `ENABLE_GITHUB_DEPENDENCY_REVIEW=true`. Lockfile auditing is not equivalent to dependency-diff review; it does not provide the latter's license/change policy checks. No repository settings were changed.

## What the 24 real-browser tests cover

1. Native DOM model discovery, enabled-only options, stable IDs, exact model selection.
2. Explicitly labelled current-model placeholder when no catalogue map exists.
3. Exactly one Send and no partial success before the mapped generation indicator completes.
4. Timeout on uncertain completion without replay.
5. Visible mapped site errors do not become assistant success.
6. Multiple response columns are rejected rather than combined.
7. Missing/duplicate composer is rejected before submission.
8. An existing answer must be cleared by New Chat before sending.
9. A broken New Chat control cannot silently reuse a previous thread.
10. Abort ends waiting without another submission.
11. Same-profile operations serialize with bounded retained conversation tabs; independent requests do not implicitly inherit another transcript.
12. Unknown models and unsupported features/parameters fail before Send.
13. Browser authorization discovers the UI model list and resolves only after explicit local confirmation, producing a UUID/provider marker rather than a website cookie/token.
14. Custom picker discovery filters hidden/locked options and uses stable IDs even when labels are identical.
15. Duplicate model IDs fail discovery rather than aliasing two choices.
16. Queued cancellation returns without dispatching after the preceding turn.
17. Browser-managed synthetic session persistence across browser restart, isolated across account and site profile directories.
18. Exact follow-ups reuse the same tab/ID, send only the new turn, cache explicit-ID retries and refresh models without another chat/tab.
19. Safe transcript-prefix inference associates a no-header follow-up without opening another tab.
20. Tab capacity evicts the oldest conversation and refuses silent reopening of its ID; explicit close releases the tab.
21. Manual history changes block continuation before another Send.
22. Explicit local cookie-file connection imports scoped synthetic cookies (including a __Host cookie) into the browser, discovers models and stores no cookie in host credentials.
23. An invalid model does not evict an existing valid conversation at capacity.
24. The actual host bridge carries a stable ID across two turns, caches a retry and exposes history-free close/list actions; closed threads return a conflict rather than replay.

New unit coverage additionally checks cookie size/expiry/domain/prefix/partition validation, same-origin file import and no import endpoint in browser mode; conversation ID/agent/account scoping, idempotency, LRU/idle cleanup, branch conflicts, bounded hashes and no-ID closed/uncertain-turn guards. Cookie-file import is a user-authorized local auth path, not a reintroduction of the retired HTTP Cookie-header adapter.


All website responses in these tests come from **synthetic fixtures** fulfilled inside the test harness. External requests are blocked. No Google account is used, no real chat is submitted, no free/paid quota is consumed, and no actual model identity/price/limit is verified. Test routing is not present in the production browser runtime.

## Public-site inspection and actual sandbox navigation attempts

The public-page retrieval tool successfully returned readable page text for all seven sites. AskAI's five returned chunks and T3's public login page were also read. G4F UI source was reviewed through the GitHub repository. That is evidence about public content/source, not an interactive session in the plugin's local browser.

A separate real Chromium navigation attempt was then made to each fixed public origin from this sandbox, without login, message submission, proxy bypass or ignoring TLS errors:

| Site | Direct sandbox Chromium navigation |
|---|---|
| Duck.ai | failed: `net::ERR_CONNECTION_CLOSED` |
| G4F Chat | failed: `net::ERR_CONNECTION_CLOSED` |
| AskAI.free | failed: `net::ERR_CONNECTION_CLOSED` |
| T3 Chat | failed: `net::ERR_CONNECTION_CLOSED` |
| Gemma AI | failed: `net::ERR_CONNECTION_CLOSED` |
| Infinall | failed: `net::ERR_CONNECTION_CLOSED` |
| Arena | failed: `net::ERR_CONNECTION_CLOSED` |

The sandbox has restricted outbound connectivity. These failures do **not** establish that the public websites are down or that the adapters work. They prevent live-browser verification here. No network restrictions or site defenses were bypassed.

## Not established / owner-operated work still required

- Live Google login or imported-cookie validity for any real site, including the provider accepting the managed desktop browser.
- Google availability on Duck.ai, G4F, Gemma or Arena. It must not be invented or forced where absent.
- A fully verified selector map for any live site. G4F is source-reviewed only; the other six intentionally stop with `BROWSER_MAPPING_REQUIRED`.
- Complete browser-runtime anonymous chat/continuation or complete current model lists on a real provider. One direct Gemma guest reply was observed later; see the dated follow-up below.
- Magpie's exact installed-version two-method UI behavior, actual credential switching/reload events, host session-ID propagation and removal of stale saved registrations in the user's installation.
- Website-thread resumption across runtime restarts (not implemented). IDs, hashes and cached replies are memory-only.
- Mobile-only or remote/headless host support (not implemented).
- Full-page/subscription/account-settings mapping behind login, or native tools/images/audio.
- Website quota errors rendered as normal assistant text without a dedicated error selector. The driver cannot reliably identify them from content alone.
- All providers/models within G4F's provider selector or virtualized/lazy-loaded pickers. The generic driver reads the mapped picker for its current UI provider only.

Use the per-site evidence, selector contract and **Done checklist** in [BROWSER-MAPPING.fa.md](BROWSER-MAPPING.fa.md) before marking a site live-verified. Tests passing is not permission to change that status automatically.

## 6.0.1 setup regression

The owner's Magpie screenshot showed `BROWSER_MAPPING_REQUIRED` before a browser opened. This was caused by `authorize()` requiring the chat map before launching the browser, not by a failed website login. Browser setup now opens without that map, but the helper clearly refuses successful confirmation when mapping is missing. Twelve unit cases (six sites, two methods each) verify browser-context access, navigation ordering, explicit warning, HTTP 409 confirmation, no catalogue, cancellation and cleanup. A further real-Chromium synthetic test covers opening the fixture with no mapping and no submission; its result must be recorded separately after execution. This change does not supply the missing live DOM maps.

## Inspection v2 follow-up

The owner's first local Duck.ai inspection reached a visible textarea and buttons, but emitted randomized classes/dynamic IDs without enough action semantics. This is user-operated DOM evidence, not a verified selector map or successful chat. No default site selectors were inferred from that report.

The follow-up inspector uses fixed, exact-match action hints, constrained ARIA states and structural paths, without exporting raw labels/IDs/classes/field values/chat content. It supports repeated snapshots and a standalone file usable in the owner's existing 6.0.1 source checkout. Local typecheck and **343 unit tests across 30 files** passed. New unit coverage checks redaction, non-fuzzy labels, 500-row cap and states. A new real-browser fixture test checks unique paths and no submission; its CI result is tracked on the follow-up PR, separately from live acceptance. These diagnostics still cannot prove assistant or generation-completion selectors.

## Focus-sensitive inspection follow-up

The owner's screenshot shows an open Duck.ai model menu, while snapshots 4/5 have no expanded controls/options. Menu dismissal on terminal focus is a plausible cause, not established causality. Inspector now accepts a bounded 1–30 second delay, checks the origin after waiting, and records document focus without clicking/pressing keys/foregrounding either window. Native radios/labels/tabindex controls are also included without raw values/text. Local typecheck and 346 unit tests passed. A new synthetic browser regression opens a native-radio menu during the delay and checks that capture neither dismisses it nor submits. CI results are tracked on PR23. No production site mapping was added from the screenshot.

## Corrections after the owner's delayed Duck.ai report

The owner followed the instructions and supplied an open-menu screenshot plus delayed snapshots. The first delayed snapshot contains six non-disabled and four disabled `menuitemradio` nodes, but all are reported invisible with null paths; document focus is true. These are **not** verified selectable models. Focus alone did not explain the diagnostic failure. No further owner rerun was requested for these changes.

Two independent implementation problems were reproduced and corrected:

- The chat driver previously treated any visible mapped busy element as active generation. A permanently visible **disabled** Stop button could therefore block a turn before Send or supply false generation evidence. The driver now checks enabled state as well as visibility, both before dispatch and while waiting. New real-browser regressions cover disabled→enabled→disabled (exactly one Send) and always-disabled (timeout, no false success). Non-control busy indicators retain normal visible-indicator behavior. This does not establish the actual Duck.ai generation lifecycle.
- The inspector previously gave an unexplained null path after 24 ancestors or at a shadow root. It now supports 64 levels and open-shadow path segments, records connection/root kind/path status, accounts for computed visibility, and samples focus and controls in the same page evaluation. Tests reproduce deep and shadow DOM; this does not prove those were the cause of the site's null paths.

Fresh local results: `npm run typecheck` passed; **348 unit tests / 30 files passed**; **30 real Chromium synthetic tests passed**; no live chat was submitted. Chromium 158.0.8127.0 and its libraries were obtained temporarily from an npm-distributed test browser, not added to package dependencies or the repository. A fresh real-browser navigation attempt to each of the seven fixed origins again returned `net::ERR_CONNECTION_CLOSED`, without ignoring TLS errors or bypassing restrictions. This is a sandbox connectivity limit, not proof of provider failure or adapter readiness. Six production maps are still absent.

## Seven-site clean CI browser research

See [the per-site evidence and limitations](PUBLIC-UI-REVIEW.fa.md). The earlier direct-sandbox network failure is no longer the only available evidence: a clean headed Chromium in GitHub Actions loaded six public origins with HTTP 200; T3 returned HTTP 429 and was not retried in later reviews. Model menus were opened only for previously observed Duck.ai/Gemma/Arena triggers. No account was used. The G4F New Chat control was corrected from this live DOM evidence; catalogue discovery then stopped with `BROWSER_CATALOGUE_UNAVAILABLE`, before the independently opted-in guest message could be sent. Therefore no successful live chat is claimed for G4F or any other site. Current local code checks: 352 unit tests in 31 files, 32 real-browser synthetic tests, and typecheck passed. All seven still have live acceptance outstanding. Optional review-job success is explicitly not an acceptance check.

## 2026-12-09 guest DOM and catalogue follow-up

- Push run [48342687757](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48342687757), guest job `148441204447`: one fixed guest prompt per site. **Gemma produced the expected `OK` reply** and an enabled Stop state was observed. Duck.ai received one dispatch and showed enabled Stop, but the expected final reply was **not confirmed within 45 seconds**; no retry was sent. This is not two-turn/runtime/Magpie acceptance. All `liveChatVerified` flags remain false.
- Push run [48345782195](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48345782195), public job `148452353373`: G4F now passes mapped catalogue discovery. The observed native select had 119 options and one duplicate value; exactly identical value/full-label native options are deduplicated. Conflicting duplicate labels still fail closed. Discovery waits up to 10 seconds on the same DOM for asynchronous options (no page reload or API call). No G4F message was authorized by this run.
- The same run's Gemma runtime job `148452352989` discovered **10 UI model choices after excluding Upgrade rows**, then timed out during the first-turn flow. No completed runtime reply or continuation was established. That report does not establish whether Send was reached. Further research is therefore preparation-only, with **no additional guest dispatch**, rather than retrying the uncertain turn. Earlier run `48344281497` stopped during model discovery.
- Text-only custom model identity is opt-in via `modelIdAttribute: "text"`. It uses exact normalized full visible option text, first visible line for the name, rejects duplicate displayed names, and avoids reselecting an exact current trigger label. This is a conservative fallback, not a stable-ID guarantee or entitlement check; the mapping must separately exclude Upgrade/locked/trial choices.
- Local validation after the implementation changes: typecheck, **355 unit tests / 32 files / 1545 assertions**, **40 Chromium synthetic tests**, and `git diff --check` passed. Synthetic tests cover delayed/disabled native catalogues, identical-vs-conflicting native duplicates, text-identity exact selection/current-choice preservation, and ambiguous visible names.

Six production maps are still absent. The Gemma candidate lives only in the gated research script, not in production defaults. No account credentials, Google sign-in, paid/trial selection, quota reset, HTTP replay or publication was used. Overall CI job success records completion of research; inspect its evidence fields for the actual site result. macOS runner completion can lag separately in the queue.

Preparation-only run [48346731174](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48346731174), job `148455777059`, subsequently reached `preparation-complete-no-dispatch`: fresh-chat, new-tab catalogue and exact current-model selection succeeded with 10 UI choices; `dispatchAttempted=false`. It did **not** repeat the uncertain first turn, validate a response, or establish the earlier timeout's cause. One extra gate regression brings the final local unit total to **356 / 32 files**; Chromium remains **40 synthetic tests**.

## 2026-12-09 exact-runtime preparation and picker dismissal

The earlier preparation-only script reproduced individual steps but omitted the real runtime's extra catalogue read. It has now been replaced with the **exact `chatTurn` pipeline**, overriding only its final `sendTurn` boundary to throw before composer fill or dispatch. The normal implementation still calls the same browser-only `sendChat`. This is not a new configuration/transport option.

- Run [48350254599](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48350254599), Gemma job `148468507236`: exact preparation timed out waiting for model options; no dispatch. This establishes that the simplified earlier preparation success did not cover the whole runtime path.
- A new Chromium fixture reproduced the custom picker's asynchronous Escape-dismissal race: discovery returned while the menu was still visible, so the next catalogue read could toggle a closing menu. The test failed before the fix. Discovery now waits up to five seconds for mapped options to be hidden after Escape; exact selection also waits for options to appear instead of enumerating before their render. No reload/retry or model fallback is involved.
- Run [48351546862](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48351546862), Gemma job `148473189635`: exact runtime preparation subsequently reached `preparation-complete-no-dispatch`, with 10 UI choices and `dispatchAttempted=false`. This supports the fix, but does not retroactively prove the cause or dispatch state of the earlier uncertain live-turn timeout. No additional guest message was sent.
- The same run's public job `148473189796` followed the actually observed same-origin AskAI **`/ai-chat`** link, without forms/login/trial clicks. It returned HTTP 200, same origin; no usable chat/models/assistant map was established. Public navigation collection excludes query/hash, conversation-like IDs and cross-origin URLs. Arena's public composer/Model/Log in controls remain observed, not verified chat; Infinall remains at its email gate. T3 was skipped after its earlier 429. Duck.ai's uncertain guest turn was not retried. G4F's catalogue remained readable; no G4F message sent.
- Runtime errors now carry only non-enumerable structural `browserStage` and `dispatchAttempted` fields for in-process research. They contain no page text, URLs, IDs or prompts; public host error handling remains unchanged. Regression tests verify both pre-dispatch failure and post-dispatch uncertainty, including refusal to resend.
- A completion/error race was also observed in the fixture suite: a website error can become visible after the loop's initial check but before the answer is returned. The final return path now rechecks the mapped error control. A deterministic regression exposes the error in that exact interval and verifies one dispatch and no successful reply.

Final local validation for this follow-up: typecheck; **356 unit tests / 32 files / 1550 assertions**; **45 Chromium synthetic tests**; `git diff --check`. No live two-turn chat, Google/cookie acceptance, new production mapping, merge or publication is claimed.

## Duck.ai-focused catalogue and continuation safety follow-up

Clean headed-browser run [48354418109](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48354418109), opted-in Duck.ai UI research, reached `catalogue-current-choice-new-chat-no-dispatch` (HTTP 200):

- Six enabled visible `menuitemradio` model choices, using observed `data-testid` identities; repeated reads matched.
- Exactly one checked current option; it was dismissed without option activation or switching.
- The observed New Chat control left an empty composer, zero user messages and no active generation.
- `dispatchAttempted=false`, `assistantMappingVerified=false`, `liveChatVerified=false`. No old uncertain message was retried, no prompt filled, no model/account/session rotation or paid/trial activation.

The new shared `discoverUIModels` function checks the site's origin and editable composer, then reads the mapped picker without requiring a fabricated assistant selector. The ordinary `discoverModels`/confirmation path still requires the full chat mapping. A separate regression verifies that read-only discovery cannot turn a partial map into a successful connection.

`selectModel` now preserves explicitly checked radio options without clicking them. During runtime continuation, `preserveCurrent` refuses an external model change or an unprovable current state rather than switching it back. A full two-turn **synthetic** runtime test proves same-tab/conversation-ID reuse, only the new follow-up prompt, zero model activations, and rejection of a third turn after external model drift with no third Send. This is not live Duck.ai continuation acceptance.

Local validation: typecheck, **357 unit tests / 32 files / 1556 assertions**; the focused new runtime regression passed, and the final full Chromium-suite result is recorded below. The live assistant/completion mapping and complete reply/continuation remain blocked; six production maps are still absent. See [PROTOCOL-DUCKAI.md](../PROTOCOL-DUCKAI.md) for the focused evidence/boundaries.

Final full validation: **49 Chromium synthetic tests passed**, alongside the 357 unit tests and typecheck above. Duck.ai live research job `148483539347` completed successfully with the evidence fields described above; that research-job success is not live chat acceptance.
