// test/browser-open.test.mjs
//
// Opening the system browser: the plugin hands a URL to the OS opener and
// nothing else. Tests pin the per-platform argv (especially the Windows
// quoting) and the refusal of non-http(s) URLs, all with an injected
// opener — no real browser is ever spawned.

import { describe, expect, test } from "bun:test"

import { openBrowser, openBrowserCommand } from "../src/auth/browser.mjs"

describe("browser: platform opener", () => {
  test("darwin uses open", () => {
    expect(openBrowserCommand("darwin")).toEqual(["open"])
  })

  test("windows uses cmd start with an empty title so & in a URL is safe", () => {
    expect(openBrowserCommand("win32")).toEqual(["cmd.exe", "/c", "start", ""])
  })

  test("linux uses xdg-open", () => {
    expect(openBrowserCommand("linux")).toEqual(["xdg-open"])
  })

  test("an unknown platform has no opener", () => {
    expect(openBrowserCommand("freebsd")).toBeNull()
  })
})

describe("browser: openBrowser", () => {
  test("it spawns the opener detached with the URL as an argv entry", async () => {
    const seen = []
    const opener = (argv, options) => {
      seen.push({ argv, options })
      return {
        // Emulate a ChildProcess: "spawn" fires once the process starts.
        on: (event, cb) => {
          if (event === "spawn") queueMicrotask(cb)
        },
        unref: () => {}
      }
    }
    const result = await openBrowser("https://app.infinall.ai/login", {
      opener,
      platform: "linux"
    })
    expect(result.ok).toBe(true)
    expect(result.command).toBe("xdg-open")
    expect(seen).toHaveLength(1)
    expect(seen[0].argv).toEqual(["xdg-open", "https://app.infinall.ai/login"])
    expect(seen[0].options.detached).toBe(true)
    expect(seen[0].options.stdio).toBe("ignore")
  })

  test("it refuses non-http(s) URLs", async () => {
    for (const bad of ["ftp://example.com/x", "javascript:alert(1)", "file:///etc/passwd", "not a url"]) {
      await expect(openBrowser(bad, { opener: () => ({}), platform: "linux" })).rejects.toMatchObject({
        code: "BROWSER_OPEN_FAILED"
      })
    }
  })

  test("it refuses a platform with no opener", async () => {
    await expect(
      openBrowser("https://example.com", { opener: () => ({}), platform: "freebsd" })
    ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED" })
  })

  test("a spawn failure becomes a safe BROWSER_OPEN_FAILED error", async () => {
    const opener = () => {
      throw new Error("xdg-open: not found")
    }
    await expect(
      openBrowser("https://example.com", { opener, platform: "linux" })
    ).rejects.toMatchObject({ code: "BROWSER_OPEN_FAILED" })
  })

  test("the error never contains the URL", async () => {
    const opener = () => {
      throw new Error("boom")
    }
    try {
      await openBrowser("https://example.com/secret-path", { opener, platform: "linux" })
      expect.unreachable()
    } catch (error) {
      expect(error.message).not.toContain("example.com")
      expect(error.message).not.toContain("secret-path")
    }
  })
})
