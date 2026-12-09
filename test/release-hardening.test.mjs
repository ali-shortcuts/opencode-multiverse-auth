import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir, platform } from "node:os"
import { loadCatalogue, saveCatalogue } from "../src/core/catalogue-cache.mjs"
import { openrouterAdapter } from "../src/adapters/openrouter.mjs"
import { gemmaOpenrouterAdapter } from "../src/adapters/gemma-openrouter.mjs"

const validModel = (id = "google/gemma-test") => ({
  id,
  name: "Gemma test",
  verifiedAt: 1_700_000_000_000,
  executable: true,
  limit: { context: 8192, output: 4096 },
  tool_call: false,
  reasoning: false,
  attachment: false,
  capabilities: { text: true, image: false, tools: false, reasoning: false }
})

describe("release hardening", () => {
  test("cache rejects invalid verification timestamps and poisoned entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "multiverse-cache-"))
    const path = join(dir, "catalogues.json")
    const key = "provider-key"
    writeFileSync(path, JSON.stringify({ [key]: {
      verifiedAt: 0,
      models: [validModel()]
    }}), { mode: 0o600 })
    expect(loadCatalogue(key, { path, now: 1_700_000_000_001 })).toBeNull()

    expect(saveCatalogue(key, {
      "../../poison": validModel("../../poison"),
      "google/gemma-test": validModel()
    }, { path, now: 1_700_000_000_001 })).toBe(true)
    const loaded = loadCatalogue(key, { path, now: 1_700_000_000_002 })
    expect(Object.keys(loaded.models)).toEqual(["google/gemma-test"])
    expect(readFileSync(path, "utf8")).not.toContain("Authorization")
    if (platform() !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
    }
  })

  test("OpenRouter unknown capabilities are false and Gemma has an isolated filter", () => {
    const mapped = openrouterAdapter.mapModels({ data: [{ id: "google/gemma-test", name: "Gemma" }] })
    expect(mapped["google/gemma-test"]).toMatchObject({ tool_call: false, reasoning: false, attachment: false })
    const gemma = gemmaOpenrouterAdapter.mapModels({ data: [
      { id: "google/gemma-test", name: "Gemma" },
      { id: "meta-llama/llama-test", name: "Gemma-compatible label" }
    ] })
    expect(Object.keys(gemma)).toEqual(["google/gemma-test"])
    expect(gemmaOpenrouterAdapter.id).not.toBe(openrouterAdapter.id)
    expect(gemmaOpenrouterAdapter.defaults).not.toBe(openrouterAdapter.defaults)
    expect(gemmaOpenrouterAdapter.fallbackModels).not.toBe(openrouterAdapter.fallbackModels)
  })
})
