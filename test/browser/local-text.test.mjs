import { test, expect } from "bun:test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readBoundedLocalText } from "../../src/browser/local-text.mjs"
const errors = { unreadable: "LOCAL_UNREADABLE", tooLarge: "LOCAL_TOO_LARGE" }

test("local configuration reader enforces actual UTF-8 byte limits and preserves missing/empty files", async () => {
  const root = await mkdtemp(join(tmpdir(), "multiverse-local-text-"))
  const file = join(root, "fixture.json")
  try {
    expect(readBoundedLocalText(file, 8, errors)).toBeNull()
    await writeFile(file, "")
    expect(readBoundedLocalText(file, 8, errors)).toBe("")
    await writeFile(file, "x".repeat(8))
    expect(readBoundedLocalText(file, 8, errors)).toBe("x".repeat(8))
    await writeFile(file, "x".repeat(9))
    expect(() => readBoundedLocalText(file, 8, errors)).toThrow("LOCAL_TOO_LARGE")
    await writeFile(file, "\u0622".repeat(5))
    expect(() => readBoundedLocalText(file, 8, errors)).toThrow("LOCAL_TOO_LARGE")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("non-regular configuration paths fail with a fixed error rather than raw local path details", async () => {
  const root = await mkdtemp(join(tmpdir(), "multiverse-non-file-"))
  try {
    let message
    try { readBoundedLocalText(root, 1024, errors) } catch (error) { message = error.message }
    expect(message).toBe("LOCAL_UNREADABLE")
    expect(message).not.toContain(root)
  } finally { await rm(root, { recursive: true, force: true }) }
})
