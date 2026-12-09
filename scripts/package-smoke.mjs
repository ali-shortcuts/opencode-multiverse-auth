// Run against a separately installed tarball, never against checkout imports.
import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"

const consumer = resolve(process.argv[2] || process.cwd())
const require = createRequire(pathToFileURL(resolve(consumer, "package.json")))
const pkgPath = require.resolve("opencode-multiverse-auth/package.json")
const pkg = JSON.parse(await readFile(pkgPath, "utf8"))
for (const entry of ["opencode-multiverse-auth", "opencode-multiverse-auth/server", "opencode-multiverse-auth/index.mjs", "opencode-multiverse-auth/plugin", "opencode-multiverse-auth/gateway"]) {
  await import(pathToFileURL(require.resolve(entry)).href)
  console.log(`Imported ${entry}`)
}
await access(resolve(pkgPath, "..", pkg.types))
await access(resolve(pkgPath, "..", "bin/inspect-controls.mjs"))
const plugins = await import(pathToFileURL(require.resolve("opencode-multiverse-auth/server")).href)
assert.equal(Object.keys(plugins).length, 7)
for (const plugin of Object.values(plugins)) {
  const hook = await plugin({})
  try {
    assert.equal(hook.auth.methods.length, 2)
    assert.ok(hook.auth.methods.every((method) => method.type === "oauth" && typeof method.authorize === "function"))
  }
  finally { await hook.dispose() }
}
let output
try {
  output = execFileSync(process.execPath, [resolve(pkgPath, "..", "bin/opencode-multiverse-auth.mjs"), "doctor", "--json"], { encoding: "utf8" })
} catch (error) {
  // Exit 1 is EXPECTED for the deliberately unmapped sites; it must still
  // produce a valid, honest diagnostic, not crash or claim live readiness.
  assert.equal(error.status, 1)
  output = error.stdout
}
const report = JSON.parse(output)
assert.equal(report.transport, "browser-ui-only")
assert.equal(report.sites.length, 7)
assert.ok(report.sites.every((site) => site.liveChatVerified === false))
console.log("Installed tarball: seven browser providers, declarations and offline diagnostic OK")
