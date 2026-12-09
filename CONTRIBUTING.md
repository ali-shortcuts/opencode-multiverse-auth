# Contributing

## What this project is

A zero-runtime-dependency Magpie / OpenCode provider plugin for Infinall
and arena.ai. It talks to private, undocumented web APIs with pasted
credentials, so the bar for a change is higher than "it works on my
machine": a change must not leak a credential, must not weaken isolation
between accounts, and must not claim a live behaviour it only proved
against a fixture.

## The non-negotiables

1. **Zero runtime dependencies.** A new dependency is a new supply-chain
   surface; the test job fails if `dependencies` is non-empty.
2. **Never log or return a raw credential, cookie, JWT, password, email,
   prompt, tool argument or session value.** Use `safeErrorMessage()` for
   outward errors and `redact()` for log lines. Add a canary test when
   you touch an error path.
3. **Never proxy a request to an unexpected origin.** The bridge fetch
   refuses cross-origin targets; the redirect policy is same-origin only.
4. **No browser automation, DOM scraping or CAPTCHA bypass.** The plugin
   never solves a challenge; a challenge page fails closed.
5. **Never weaken the loopback callback, Host validation, the HTTPS
   requirement, redaction or per-account isolation.**
6. **Do not invent upstream features.** A feature is only real when a
   protocol fixture or a test proves the shape.
7. **Keep OpenCode 1.x, OpenCode 2.x and magpie compatibility.** The
   package job proves all three entry points load from the tarball.
8. **Preserve cancellation.** `AbortSignal` propagates to every upstream
   call; a cancelled stream is never delivered as complete.
9. **Never execute tools.** The plugin only translates validated model
   output into OpenAI-compatible `tool_calls`.
10. **No real credentials** in tests, fixtures, commits, logs or docs.
    Fixtures use `fake-…` placeholders, and a test asserts they stay
    sanitised.

## Workflow

```sh
bun test            # the full suite — must be green in any timezone
node --check src/core/your-file.mjs   # the syntax gate, for every .mjs
npm run typecheck   # JSDoc type checking, no emit
npx opencode-multiverse-auth doctor   # the pre-flight check
```

- Work on a branch; one concern per pull request.
- If you touch a protocol shape, update the matching fixture in
  `test/fixtures/` and the contract test, and say in the PR whether the
  shape was verified live or only against the fixture. **Never update
  "last verified" from a fixture.**
- If you touch an error path, add a canary test.
- If you touch a stream parser, add a chunk-boundary test.
- Update `CHANGELOG.md` under `[Unreleased]`.

## Reporting a problem

- **Bug:** open an issue with the output of the self-test and a
  redacted log. **Never paste a credential, a cookie or a session
  value.** If you think one is required to explain the bug, it is not —
  describe the shape instead.
- **Protocol break** (a lane stopped working after a site change): use
  the protocol-break template and include the doctor output, the
  failing contract name, and the redacted error. Do not include a
  credential or a raw upstream response.
- **Security issue:** do not file it publicly. Use GitHub's private
  vulnerability reporting on the repository (Security → Report a
  vulnerability). If that is unavailable, open an issue titled
  "security: <short description>" with no details and no credential,
  and a maintainer will contact you for the details privately.

## Releases

Publish a GitHub release with a `vX.Y.Z` tag pointing to the verified
commit on `main`. The release workflow checks that the tag matches
`package.json`, tests and packs the package, attaches the tarball and
SBOM, then optionally publishes the tested tarball to npm with provenance.
Maintainers only.

Set the GitHub Actions repository variable `NPM_PUBLISH_MODE` to one of:

- `auto` (default): use the `NPM_TOKEN` repository secret when configured,
  otherwise skip npm and use the GitHub release asset.
- `trusted`: use npm trusted publishing for an existing npm package. Set
  the package's trusted publisher to this GitHub repository and workflow
  `release.yml`. A package that does not exist yet needs an authorized first
  publish before this setting can be configured on npm.
- `token`: require `NPM_TOKEN`, with publish permission for the package.
- `off`: publish only to GitHub.

Check the workflow summary and the npm registry before telling users to
update by npm package name. A successful GitHub release alone does not
mean that npm has the package.

Prereleases are published under npm's `next` dist-tag. An RC fails if npm
publication is not configured. A release is only reported as npm-verified
when `npm view` returns the exact version.
