# Install the experimental build in Magpie

This is an experimental browser-only build, not seven accepted live integrations. The npm registry may contain an older release; no npm publication or merge is implied by these instructions. Current evidence is in [READINESS.md](READINESS.md).

## Requirements and backup

- Node.js 20+, a graphical desktop, and local Chrome or Edge.
- Back up the host configuration. Remove only this package's obsolete connections/configuration; do not modify unrelated providers.
- Do not share browser profiles, cookies, tokens, account screenshots or private conversation exports.

## Build and install a local package

From the source checkout:

```sh
npm ci
npm run build
npm pack
```

To install a provided tarball into a permanent dedicated directory:

```sh
mkdir multiverse-v6-test
tar -xzf opencode-multiverse-auth-6.0.1.tgz -C multiverse-v6-test
cd multiverse-v6-test/package
npm install --omit=dev --ignore-scripts --no-audit --no-fund
magpie plugin add /absolute/path/to/multiverse-v6-test/package
```

The tarball includes compiled output. Dependency installation requires internet; the plugin does not download a browser automatically. Keep the installation directory in place. Do not load both old and new package copies. Restart Magpie after changing plugins. Installing the unversioned registry name is not a way to obtain this unreleased source build.

## What to expect

- Exactly seven providers: `duckai`, `g4f`, `askai`, `t3-chat`, `gemma`, `infinall`, `arena`.
- Two methods each: browser/permitted guest and own-site JSON cookie import into a local browser.
- Five default maps are incomplete. G4F has a source-reviewed map but no completed live chat acceptance; Gemma has a verified two-turn guest runtime flow, not full Google/cookie/second-model/installed-Magpie acceptance.
- Unmapped browser mode opens setup for inspection, but confirmation fails with `BROWSER_MAPPING_REQUIRED` until a reviewed map is configured and the connection restarted. Cookie mode navigates after import. Repeating login/import cannot supply a missing map.
- `doctor` is offline; exit code 1 is expected while setup/mappings are incomplete. It must not claim a live chat passed.
- Actual selectable model choices appear only after connected UI discovery. There is no invented default model list.
- Google is manual where the website offers it. The host's `oauth` method name is an asynchronous browser contract, not mandatory Google registration.

See [BROWSER-MAPPING.md](BROWSER-MAPPING.md), [SESSIONS.md](SESSIONS.md), [HOSTS-AND-AGENTS.md](HOSTS-AND-AGENTS.md) and [SECURITY.md](../SECURITY.md).

## Acceptance after installation

Verify host loading, model refresh, one complete response, cancellation and exact same-conversation follow-up for each authorized site/mode. Do not count browser launch, a model menu, successful cookie parsing or synthetic tests as acceptance. Do not replay uncertain turns or bypass access restrictions. Record only sanitized outcomes, never credentials or private transcripts.
