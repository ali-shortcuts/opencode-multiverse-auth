// Bound local configuration reads before buffering/decoding. Not a transport.
import { openSync, closeSync, fstatSync, readSync, constants } from "node:fs"

export function readBoundedLocalText(file, maxBytes, { unreadable, tooLarge }) {
  let descriptor
  try { descriptor = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK || 0)) }
  catch (error) { if (error.code === "ENOENT") return null; throw new Error(unreadable) }
  try {
    const metadata = fstatSync(descriptor)
    if (!metadata.isFile()) throw new Error(unreadable)
    if (metadata.size > maxBytes) throw new Error(tooLarge)
    const buffer = Buffer.alloc(maxBytes + 1)
    let bytes = 0
    while (bytes < buffer.length) {
      const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, null)
      if (!count) break
      bytes += count
    }
    // Reading one extra byte also detects growth after the metadata check.
    if (bytes > maxBytes) throw new Error(tooLarge)
    return buffer.toString("utf8", 0, bytes)
  } catch (error) {
    throw new Error(error.message === tooLarge ? tooLarge : unreadable)
  } finally { try { closeSync(descriptor) } catch {} }
}
