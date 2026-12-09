# Integration status report

**Repository status as of 9 December 2026:** documented AskAI.free and Google Gemini API adapters have been added. Services without a dependable, documented public chat API have not been given guessed endpoints. This report describes the repository working tree; no public release or live verification with production credentials has taken place.

## Status by service

| Service | Plugin status | Sign-in and limits |
| --- | --- | --- |
| Infinall | Existing web-chat bridge | Uses the user's account; private web protocol can change |
| Arena / LMArena | Existing web-chat bridge and separate official API provider | The official API is recommended for Magpie; the web bridge remains experimental |
| G4F | Existing public and API-key provider lanes | Model availability depends on the selected route and upstream service |
| AskAI.free | Documented OpenAI-compatible API adapter implemented | Requires an API key from an eligible Pro or Max account; models are listed for that key |
| Google Gemini API | Documented OpenAI-compatible API provider implemented | Requires a Google AI Studio API key; models are listed for that key |
| Duck.ai | Browser handoff only; no prompt transfer | No sign-in for the handoff; plugin chat requests fail closed. Its terms restrict automated querying [3] |
| T3 Chat | Not implemented | Reviewed public documentation does not provide a dependable chat API for CLI integration |
| GemmaAI.online | Not implemented | Google Gemini API is a separate service and does not connect to GemmaAI.online |
| `httpdone/magpie-aws-quick` | Its private web protocol has not been copied | The Magpie plugin structure was reviewed [4]; unpublished service behavior was not reproduced |

See the [Infinall protocol guide](../PROTOCOL-INFINALL.md), [Arena protocol guide](../PROTOCOL-ARENA.md), and [G4F protocol guide](../PROTOCOL-G4F.md) for existing connectors. The new documented APIs are described in the [AskAI protocol guide](../PROTOCOL-ASKAI.md) and [Google Gemini protocol guide](../PROTOCOL-GOOGLE-GEMINI.md).

## AskAI.free implementation

`src/adapters/askai.mjs` connects only to `https://askai.free/v1`. The plugin accepts an API key, obtains models from `GET /models`, and removes entries that the API marks `available: false`.

The API does not document upstream streaming. The adapter sends `stream: false`. If the CLI requests SSE, the plugin buffers the complete answer and then emits compatible events. Requests that include tools are rejected because the published API contract does not document tool calling. The API origin and route paths are pinned so configuration options cannot redirect the key to another host.

This integration requires an eligible account and API key. It is not an anonymous replacement for the AskAI website chat. The published contract is described in the AskAI API documentation [1].

## Google Gemini implementation

`src/adapters/google-gemini.mjs` uses Google's OpenAI compatibility endpoint at `https://generativelanguage.googleapis.com/v1beta/openai`. It requires a Google AI Studio API key and discovers models through `GET /models`. The plugin does not ship guessed model IDs or a static model fallback.

A Gemma model appears only if Google's live catalogue exposes it to that API key. This does not connect the plugin to GemmaAI.online. The adapter pins the Google origin and paths. Google's OpenAI compatibility guide documents this endpoint [2].

## Security and compatibility decisions

Credentials are sent only to each documented API origin. AskAI and Google endpoint paths cannot be overridden by caller-supplied options. The plugin does not proxy web-session cookies or API keys to other hosts.

The project does not guess private endpoints for T3 Chat or GemmaAI.online. It does not send Duck.ai chat prompts automatically. It does not bypass CAPTCHA, MFA, anti-bot controls, or service rate limits. Existing Infinall and Arena web bridges remain separate from their official API routes.

## Tests and release state

The latest full local test run passed **671 tests across 53 files**. JavaScript syntax checks, `npm run typecheck`, the no-network smoke example, and `git diff --check` also passed. The new API tests use fixtures to cover endpoint pinning, live model-list mapping, invalid credentials, AskAI tool-call rejection, and AskAI's buffered SSE response. The npm lockfile version now matches the package manifest at `4.0.0`.

These results describe local tests, not live production-account verification. Commit `f7f11bf` was pushed to the `docs/integration-status-and-cleanup` branch in the repository. No pull request, tag, GitHub Release, or npm publication has been made.

Run the checks from the repository root:

```sh
bun test
for f in index.mjs opencode.mjs src/registry.mjs src/adapters/askai.mjs src/adapters/google-gemini.mjs test/documented-apis.test.mjs; do node --check "$f" || exit 1; done
npm run typecheck
node examples/smoke.mjs
git diff --check
```

## References

[1]: https://askai.free/api "AskAI.free API documentation"
[2]: https://ai.google.dev/gemini-api/docs/openai "Google Gemini OpenAI compatibility guide"
[3]: https://duckduckgo.com/duckai/privacy-terms "Duck.ai privacy and terms"
[4]: https://github.com/httpdone/magpie-aws-quick "Magpie AWS Quick source repository"
