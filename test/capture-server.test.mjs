// test/capture-server.test.mjs
//
// The shared loopback server for a browser sign-in. The point of these
// tests is the refusals: a loopback listener is reachable by any local
// process and any page that can navigate to 127.0.0.1, so most of the
// surface is "must not". No real credentials are used; the captured value
// is a canary string, and the tests assert it never appears in a page,
// a JSON response or a log line.

import { describe, expect, test } from "bun:test"

import {
  startCaptureServer,
  buildHelperPage,
  buildBookmarklet
} from "../src/auth/capture-server.mjs"

const CANARY = "canary-capture-value-9f27"

async function start(options = {}) {
  const server = await startCaptureServer({
    state: "state-canary-1234",
    timeoutMs: 5000,
    onCapture: async () => "captured",
    onCallback: async () => "Signed in.",
    ...options
  })
  return server
}

describe("capture-server: loopback binding and Host validation", () => {
  test("it binds 127.0.0.1 only", async () => {
    const server = await start()
    try {
      expect(server.captureUrl.startsWith("http://127.0.0.1:")).toBe(true)
      expect(server.port).toBeGreaterThan(0)
    } finally {
      server.close()
    }
  })

  test("a non-loopback Host is refused on GET and POST", async () => {
    const server = await start()
    try {
      const get = await fetch(`${server.captureUrl.replace("/capture", "/helper")}`, {
        headers: { host: "evil.example.com" }
      })
      expect(get.status).toBe(421)
      const post = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json", host: "evil.example.com" },
        body: JSON.stringify({ state: "state-canary-1234", value: CANARY })
      })
      expect(post.status).toBe(421)
      // The refused attempt did not consume the server: a good capture
      // still works afterwards.
      const good = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", value: CANARY })
      })
      expect(good.status).toBe(200)
    } finally {
      server.close()
    }
  })

  test("unknown routes are 404 and do not consume the attempt", async () => {
    const server = await start()
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/nope`)
      expect(res.status).toBe(404)
      const good = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", value: CANARY })
      })
      expect(good.status).toBe(200)
    } finally {
      server.close()
    }
  })
})

describe("capture-server: POST /capture", () => {
  test("a correct capture succeeds and never echoes the credential", async () => {
    const server = await start()
    try {
      const res = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", kind: "access", value: CANARY })
      })
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(body).toBe(JSON.stringify({ ok: true }))
      expect(body).not.toContain(CANARY)
      const result = await server.result
      expect(result.ok).toBe(true)
      expect(result.kind).toBe("capture")
      expect(JSON.stringify(result)).not.toContain(CANARY)
    } finally {
      server.close()
    }
  })

  test("a state mismatch is rejected and does not consume the attempt", async () => {
    const server = await start()
    try {
      const bad = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "wrong-state", value: CANARY })
      })
      expect(bad.status).toBe(400)
      expect((await bad.json()).error).toBe("state_mismatch")
      const good = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", value: CANARY })
      })
      expect(good.status).toBe(200)
    } finally {
      server.close()
    }
  })

  test("a second capture after settle is refused", async () => {
    const server = await start()
    try {
      await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", value: CANARY })
      })
      const second = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", value: CANARY })
      })
      expect(second.status).toBe(409)
    } finally {
      server.close()
    }
  })

  test("malformed, empty and oversized bodies are refused", async () => {
    const server = await start({ maxBodyBytes: 64 })
    try {
      const badJson = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json"
      })
      expect(badJson.status).toBe(400)
      expect((await badJson.json()).error).toBe("bad_json")

      const empty = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234" })
      })
      expect(empty.status).toBe(400)
      expect((await empty.json()).error).toBe("no_credential")

      const big = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", value: "x".repeat(200) })
      })
      expect(big.status).toBe(413)
    } finally {
      server.close()
    }
  })

  test("a capture handler rejection fails closed without the credential", async () => {
    const server = await start({
      onCapture: async () => {
        const error = new Error("credential rejected")
        error.code = "REJECTED"
        throw error
      }
    })
    try {
      const res = await fetch(server.captureUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "state-canary-1234", value: CANARY })
      })
      expect(res.status).toBe(400)
      const body = await res.text()
      expect(body).not.toContain(CANARY)
      expect((await server.result).ok).toBe(false)
    } finally {
      server.close()
    }
  })
})

describe("capture-server: GET /callback", () => {
  test("a code callback works and a missing code does not consume the attempt", async () => {
    const server = await start()
    try {
      const empty = await fetch(`${server.url}?state=state-canary-1234`)
      expect(empty.status).toBe(400)
      const good = await fetch(`${server.url}?code=code-canary&state=state-canary-1234`)
      expect(good.status).toBe(200)
      const result = await server.result
      expect(result.ok).toBe(true)
      expect(result.kind).toBe("callback")
      expect(result.code).toBe("code-canary")
    } finally {
      server.close()
    }
  })

  test("an access_denied callback ends the attempt", async () => {
    const server = await start()
    try {
      const res = await fetch(`${server.url}?error=access_denied&state=state-canary-1234`)
      expect(res.status).toBe(200)
      const result = await server.result
      expect(result.ok).toBe(false)
      expect(result.reason).toBe("access_denied")
    } finally {
      server.close()
    }
  })
})

describe("capture-server: timeout and close", () => {
  test("a timeout settles the attempt and closes the port", async () => {
    const server = await start({ timeoutMs: 30 })
    const result = await server.result
    expect(result.ok).toBe(false)
    expect(result.reason).toBe("timeout")
    // The port is closed: a new connection is refused.
    await expect(fetch(server.captureUrl, { method: "POST", body: "{}" })).rejects.toThrow()
  })

  test("close() settles as closed", async () => {
    const server = await start()
    server.close()
    const result = await server.result
    expect(result.ok).toBe(false)
    expect(result.reason).toBe("closed")
  })
})

describe("capture-server: helper page and bookmarklet", () => {
  test("the helper page names the mint endpoint and never shows a credential", () => {
    const html = buildHelperPage({
      state: "state-canary-1234",
      mintUrl: "https://api.infinall.ai/api/v1/auth/refresh",
      mintMethod: "POST",
      tokenPath: "data.accessToken",
      captureUrl: "http://127.0.0.1:9/capture",
      providerLabel: "Infinall"
    })
    expect(html).toContain("api.infinall.ai/api/v1/auth/refresh")
    expect(html).toContain("data.accessToken")
    expect(html).toContain("127.0.0.1:9/capture")
    expect(html).not.toContain(CANARY)
    // It fetches with credentials (the browser attaches the login cookie)
    // and posts to the loopback capture URL.
    expect(html).toContain('credentials: "include"')
    expect(html).not.toContain("document.cookie")
  })

  test("the helper page is served from the server", async () => {
    const server = await start({
      helper: {
        mintUrl: "https://api.infinall.ai/api/v1/auth/refresh",
        providerLabel: "Infinall"
      }
    })
    try {
      const res = await fetch(server.helperUrl)
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain("Infinall")
      expect(html).not.toContain(CANARY)
    } finally {
      server.close()
    }
  })

  test("the bookmarklet posts a minted token to loopback and reads no cookie", () => {
    const marklet = buildBookmarklet({
      captureUrl: "http://127.0.0.1:9/capture",
      state: "state-canary-1234",
      mintUrl: "https://api.infinall.ai/api/v1/auth/refresh",
      tokenPath: "data.accessToken"
    })
    // A bookmarklet is a javascript: URL by construction. Parse it as a URL
    // (rather than a string-prefix scheme check, which CodeQL flags as an
    // incomplete scheme check) and verify the protocol.
    expect(new URL(marklet).protocol).toBe("javascript:")
    const code = decodeURIComponent(marklet.slice("javascript:".length))
    expect(code).toContain("127.0.0.1:9/capture")
    expect(code).toContain("api.infinall.ai/api/v1/auth/refresh")
    expect(code).toContain("data.accessToken")
    expect(code).toContain('credentials:"include"')
    expect(code).not.toContain("document.cookie")
    expect(code).not.toContain("localStorage")
    expect(code).not.toContain(CANARY)
  })
})
