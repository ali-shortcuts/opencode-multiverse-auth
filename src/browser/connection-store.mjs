// Local atomic registry writes. A committed rename must never be reported as
// a failed save merely because releasing its lock failed: callers might then
// remove the profile now referenced by the registry. No credential transport.
import * as fs from "node:fs/promises"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"

export async function persistConnections(file, update, io = fs) {
  await io.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  let lock
  try { lock = await io.open(`${file}.lock`, "wx", 0o600) }
  catch { throw new Error("BROWSER_CONNECTIONS_BUSY") }
  let cleanupPending = false
  try {
    // Read/merge happens under the same single-writer lock as the rename.
    const connections = await update()
    await io.writeFile(temporary, JSON.stringify({ connections }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    await io.rename(temporary, file)
  } finally {
    try { await io.unlink(temporary) } catch (error) { if (error.code !== "ENOENT") cleanupPending = true }
    let closed = false
    try { await lock.close(); closed = true } catch { cleanupPending = true }
    // If close is uncertain, retain the lock rather than letting another
    // writer race a descriptor whose release was not confirmed.
    if (closed) {
      try { await io.unlink(`${file}.lock`) } catch (error) { if (error.code !== "ENOENT") cleanupPending = true }
    }
  }
  // Only reached after rename succeeded. Earlier errors keep their original
  // outcome even when cleanup also fails; they never trigger another write.
  return { cleanupPending }
}
