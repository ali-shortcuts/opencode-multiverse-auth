// @ts-check
// src/auth/browser.mjs
//
// Opening the system browser to a provider login page, with no dependency
// and no shell.
//
// This is deliberately not browser automation: it hands a URL to the
// operating system's own opener and returns as soon as the opener is
// spawned. The browser that opens is the user's browser, on the user's
// machine, showing the provider's own login page; the plugin never drives
// it, never reads from it and never sees what the user types.
//
// The URL is launched with execFile and an argument array, never through a
// shell, so a URL cannot inject a command. Only http(s) URLs are opened.

import { execFile } from "node:child_process"
import { codedError } from "../core/errors.mjs"

/**
 * A spawned child process, or a test fake with the same surface.
 *
 * @typedef {Object} SpawnedChild
 * @property {function(string, function(...unknown): void): unknown} [on]
 * @property {function(): void} [unref]
 */

/**
 * openBrowserCommand(platform) -> [command, ...args] | null
 *
 * The platform opener, as an argv array (the URL is appended by the
 * caller). Windows only (Windows 10/11, Chrome/Edge): null on every other
 * platform, so openBrowser fails closed with BROWSER_OPEN_FAILED there.
 * macOS and Linux support was removed. Pure, so tests can pin the Windows
 * quoting without spawning anything.
 *
 * @param {string} [platform]
 * @returns {string[] | null}
 */
export function openBrowserCommand(platform = process.platform) {
  if (platform === "win32") return ["cmd.exe", "/c", "start", ""]
  return null
}

/**
 * openBrowser(url, { opener, platform }) -> { ok, command }
 *
 * Spawns the platform opener detached and unref'd, so the browser outlives
 * the plugin process and never holds it open. Resolves once the opener is
 * spawned, not when the browser exits. Throws a safe error (code
 * BROWSER_OPEN_FAILED) when the platform has no opener or spawning fails.
 * The URL itself is never logged.
 *
 * @param {string} url
 * @param {{ opener?: function(string[], object): unknown, platform?: string }} [options]
 * @returns {Promise<{ ok: boolean, command: string }>}
 */
export async function openBrowser(url, { opener, platform = process.platform } = {}) {
  let target
  try {
    target = new URL(String(url || ""))
  } catch {
    throw codedError("BROWSER_OPEN_FAILED", "Refused to open a browser URL that does not parse.")
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw codedError("BROWSER_OPEN_FAILED", "Refused to open a non-http(s) browser URL.")
  }

  const base = openBrowserCommand(platform)
  if (!base) {
    throw codedError("BROWSER_OPEN_FAILED", `No system browser opener known for ${platform}.`)
  }
  const argv = [...base, target.toString()]
  const spawn = opener || ((args, options) => execFile(args[0], args.slice(1), options))

  await /** @type {Promise<void>} */ (
    new Promise((resolve, reject) => {
      /** @type {SpawnedChild | undefined} */
      let child
      try {
        child = /** @type {SpawnedChild} */ (spawn(argv, { detached: true, stdio: "ignore" }))
      } catch (error) {
        reject(error)
        return
      }
      if (child && typeof child.on === "function") {
        child.on("error", reject)
        child.on("spawn", () => resolve())
        if (typeof child.unref === "function") child.unref()
        return
      }
      resolve()
    })
  ).catch((error) => {
    const wrapped = codedError("BROWSER_OPEN_FAILED", "The system browser could not be opened.")
    wrapped.cause = error
    throw wrapped
  })

  return { ok: true, command: argv[0] }
}
