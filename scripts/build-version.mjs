import { readFileSync, writeFileSync, rmSync } from "node:fs"

const output = new URL("../src/core/version.generated.mjs", import.meta.url)
if (process.argv.includes("--clean")) {
  rmSync(output, { force: true })
} else {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  writeFileSync(output, `export default ${JSON.stringify(version)}\n`)
}
