# Release and CI diagnosis

## Repository architecture map

| Public entry point | Canonical implementation | Registry / cache / transport | Covering checks |
| --- | --- | --- | --- |
| `.` | `opencode2.mjs` | legacy registry in `src/registry.mjs`; in-memory account catalogue plus `src/core/catalogue-cache.mjs`; `src/core/http.mjs` | `test/opencode2.test.mjs`, `test/catalogue-refresh.test.mjs` |
| `./server` | `opencode.mjs` | legacy registry and adapter `.mjs` files; account cache and redirect-safe HTTP transport | `test/package.test.mjs`, legacy Bun suite |
| `./index.mjs` | `index.mjs` | same legacy `.mjs` registry; exposes `_internal` for fixtures and diagnostics | `test/conformance.test.mjs`, `test/selftest.test.mjs` |
| `./plugin` | `dist/plugin.js` from `src/plugin.ts` | TypeScript plugin/core types; build output only, no legacy runtime import | `npm run build`, `npm run typecheck`, tarball smoke |
| `./gateway` | `dist/gateway/server.js` from `src/gateway/server.ts` | TypeScript gateway/model registry; separate from legacy catalogue cache | `npm run build`, tarball smoke |

The `.mjs` registry remains the runtime source for the OpenCode/Magpie entry
points. The TypeScript tree is a separately built public surface; its shared
wire types and model-registry tests are the parity boundary, not an implicit
replacement of the legacy implementation. No live endpoint or authenticated
chat is verified by this diagnosis.

## Verified failures

- GitHub release runs [v2.9.1](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48120244986) and [v2.10.0](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48127864277): tag check, tests, lockfile install/typecheck, pack, tarball doctor, SBOM and asset upload all succeeded. Only **publish to npm (provenance)** failed. The npm registry returned 404 for the package on inspection. GitHub's log download endpoint returned EOF for both runs; the exact npm error (permissions, credential, provenance or otherwise) is not available. Do not treat the absence of a package as evidence of one particular credential failure.
- [Scheduled CI #62](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48116722779): the package, Linux and Windows jobs passed. Both macOS jobs had **no recorded steps**. GitHub annotated the macOS latest job: “The job was not acquired by Runner of type hosted even after multiple attempts” and reported macOS arm64 runner capacity constraints. [CI #72](https://github.com/ali-shortcuts/opencode-multiverse-auth/actions/runs/48127829101) also had a cancelled macOS latest job with no steps. Long run duration is not evidence of an assertion or Bun hang in these cases. A job timeout cannot fix runner acquisition.

## Local reproduction and resource audit

Reproduce the credential-free stages with `npm ci --no-audit --no-fund`, `bun test --timeout 20000`, `npm run typecheck`, `npm pack`, install the resulting tarball in a temporary directory, run its `doctor`, and generate `npm sbom --sbom-format cyclonedx --omit dev`. Verify registry visibility with `npm view opencode-multiverse-auth@<version> version`; only a configured publishing workflow should publish.

The audit found a stale abort listener on successful transport backoff (`sleep`) and timers that could keep an otherwise idle process alive (`sleep`, `withTimeout`). Request scopes already removed the parent abort listener in `dispose`. Capture and callback server tests close their fixtures in `finally`; the CI package smoke's background fake server did not have a failure-path trap. These are lifecycle hardening changes, not explanations for macOS jobs that never started. The account-level refresh single-flight and atomic vault rename already existed; retain both and regression-test the rotating path.

The current package installed and loaded both host entry points from its tarball, and generated an SBOM. Its doctor JSON was valid; both live TLS probes reported unreachable in this sandbox. Tests use fixtures and do not establish authenticated live compatibility. The npm publish/verify shell path was exercised against a stub, not the real registry. No release candidate or final tag was created.
