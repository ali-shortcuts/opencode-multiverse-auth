// test/auth.test.mjs
//
// The primitives a browser sign-in needs, tested now so they are correct and
// reviewed before either service publishes a connect flow. Nothing here is
// wired into a live sign-in: neither lane offers one (see pkce.mjs).
//
// The point of these tests is the refusals, not the happy path. A local
// callback listener is reachable by any process on the machine and by any page
// that can navigate to 127.0.0.1, so most of the surface is "must not".

import { describe, expect, test } from "bun:test"

import {
  start as startPkce,
  createVerifier,
  challengeFor,
  verifyState,
  buildAuthorizeUrl
} from "../src/auth/pkce.mjs"
import { listen } from "../src/auth/callback-server.mjs"

describe("pkce: verifier and challenge", () => {
  test("verifiers are 43+ chars of the RFC 7636 alphabet", () => {
    for (let i = 0; i < 32; i++) {
      const v = createVerifier()
      expect(v.length).toBeGreaterThanOrEqual(43)
      expect(v.length).toBeLessThanOrEqual(128)
      expect(/^[A-Za-z0-9\-._~]+$/.test(v)).toBe(true)
    }
  })

  test("verifiers are unique", () => {
    const seen = new Set()
    for (let i = 0; i < 200; i++) seen.add(createVerifier())
    expect(seen.size).toBe(200)
  })

  test("the challenge is S256 base64url and matches the verifier", () => {
    const v = createVerifier()
    const c = challengeFor(v)
    expect(c).toBe(challengeFor(v))
    expect(c).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(c).not.toBe(v)
  })
})

describe("pkce: state", () => {
  test("a matching state verifies", () => {
    const a = startPkce()
    const b = startPkce()
    expect(verifyState(a.state, a.state)).toBe(true)
    expect(verifyState(a.state, b.state)).toBe(false)
  })

  test("empty never matches empty", () => {
    expect(verifyState("", "")).toBe(false)
    expect(verifyState(null, null)).toBe(false)
    expect(verifyState(undefined, "x")).toBe(false)
  })

  test("a prefix of the real state is not accepted", () => {
    const a = startPkce()
    expect(verifyState(a.state, a.state.slice(0, -1))).toBe(false)
  })
})

describe("pkce: the authorize URL", () => {
  test("carries state and challenge, never the verifier", () => {
    const attempt = startPkce()
    const url = attempt.authorize("https://example.test/authorize", {
      client_id: "cid",
      redirect_uri: "http://127.0.0.1:1234/callback",
      scope: "openid offline_access"
    })
    expect(url).toContain("code_challenge_method=S256")
    expect(url).toContain(`state=${attempt.state}`)
    expect(url).toContain(`code_challenge=${attempt.challenge}`)
    expect(url).not.toContain("code_verifier")
  })

  test("drops empty parameters instead of sending blanks", () => {
    const url = buildAuthorizeUrl("https://example.test/a", {
      client_id: "cid",
      scope: "",
      audience: undefined
    })
    expect(url).not.toContain("scope=")
    expect(url).not.toContain("audience=")
  })
})

describe("pkce: finishing a sign-in", () => {
  test("a good callback returns the code and the verifier", () => {
    const attempt = startPkce()
    const { code, verifier } = attempt.finish(
      `http://127.0.0.1:1234/callback?code=the-code&state=${attempt.state}`
    )
    expect(code).toBe("the-code")
    expect(challengeFor(verifier)).toBe(attempt.challenge)
  })

  test("a wrong state is rejected before the code is read out", () => {
    const attempt = startPkce()
    let err
    try {
      attempt.finish("http://127.0.0.1:1234/callback?code=evil&state=not-the-state")
    } catch (e) {
      err = e
    }
    expect(err?.code).toBe("STATE_MISMATCH")
  })

  test("an upstream refusal is reported as a refusal, not a success", () => {
    const attempt = startPkce()
    let err
    try {
      attempt.finish(`http://127.0.0.1:1234/callback?error=access_denied&state=${attempt.state}`)
    } catch (e) {
      err = e
    }
    expect(err?.code).toBe("ACCESS_DENIED")
  })

  test("a callback with no code is rejected", () => {
    const attempt = startPkce()
    let err
    try {
      attempt.finish(`http://127.0.0.1:1234/callback?state=${attempt.state}`)
    } catch (e) {
      err = e
    }
    expect(err?.code).toBe("NO_CODE")
  })
})

describe("callback server: the refusals", () => {
  test("a stray request does not consume the attempt", async () => {
    const srv = await listen({ onCallback: () => "ok" })
    try {
      expect((await fetch(srv.url)).status).toBe(400) // no code
      expect((await fetch(srv.url.replace("/callback", "/other"))).status).toBe(404)
      // The attempt is still live, so the real callback still works.
      const good = await fetch(`${srv.url}?code=C&state=S`)
      expect(good.status).toBe(200)
      expect((await srv.result).ok).toBe(true)
    } finally {
      srv.close()
    }
  })

  test("a non-loopback Host header is refused (DNS rebinding)", async () => {
    const srv = await listen({ onCallback: () => "ok" })
    try {
      const res = await fetch(`${srv.url}?code=C&state=S`, {
        headers: { host: "evil.example.com" }
      })
      expect(res.status).toBe(421)
      // The attempt is untouched: a foreign Host must not consume it, and the
      // real callback still works afterwards.
      expect((await fetch(`${srv.url}?code=C&state=S`)).status).toBe(200)
      expect((await srv.result).ok).toBe(true)
    } finally {
      srv.close()
    }
  })

  test("a second callback cannot replay the first", async () => {
    const srv = await listen({ onCallback: () => "ok" })
    try {
      await fetch(`${srv.url}?code=FIRST&state=S`)
      await srv.result
      // The listener closes itself; a request now fails to connect at all,
      // and if it does land it is answered 409, never treated as a sign-in.
      const again = await fetch(`${srv.url}?code=SECOND&state=S`).catch(() => null)
      expect(again === null || again.status === 409 || again.status === 503).toBe(true)
    } finally {
      srv.close()
    }
  })

  test("an onCallback failure is reported, not swallowed as success", async () => {
    const srv = await listen({
      onCallback() {
        const e = new Error("state mismatch")
        e.code = "STATE_MISMATCH"
        throw e
      }
    })
    try {
      expect((await fetch(`${srv.url}?code=C&state=WRONG`)).status).toBe(400)
      const result = await srv.result
      expect(result.ok).toBe(false)
      expect(result.reason).toBe("STATE_MISMATCH")
    } finally {
      srv.close()
    }
  })

  test("a cancelled sign-in ends cleanly", async () => {
    const srv = await listen({ onCallback: () => "ok" })
    try {
      await fetch(`${srv.url}?error=access_denied&state=S`)
      const result = await srv.result
      expect(result.ok).toBe(false)
      expect(result.reason).toBe("access_denied")
    } finally {
      srv.close()
    }
  })

  test("the timeout closes the port and reports why", async () => {
    const srv = await listen({ onCallback: () => "ok", timeoutMs: 40 })
    const result = await srv.result
    expect(result.ok).toBe(false)
    expect(result.reason).toBe("timeout")
  })

  test("it binds 127.0.0.1, never 0.0.0.0", async () => {
    const srv = await listen({ onCallback: () => "ok" })
    try {
      expect(srv.url.startsWith("http://127.0.0.1:")).toBe(true)
      const { networkInterfaces } = await import("node:os")
      // Reachability from a non-loopback address is the thing being ruled out:
      // a connection attempt to the LAN IP on that port must not answer.
      const lan = Object.values(networkInterfaces())
        .flat()
        .find((i) => i && i.family === "IPv4" && !i.internal)
      if (!lan) return // no non-loopback interface in this sandbox
      const res = await fetch(`http://${lan.address}:${srv.port}/callback?code=C&state=S`, {
        signal: AbortSignal.timeout(800)
      }).catch(() => null)
      expect(res).toBe(null)
    } finally {
      srv.close()
    }
  })
})

describe("callback server: the responses", () => {
  test("a successful callback returns a page with no script and no framing", async () => {
    const srv = await listen({ onCallback: () => "signed in" })
    try {
      const res = await fetch(`${srv.url}?code=C&state=S`)
      expect(res.status).toBe(200)
      const csp = res.headers.get("content-security-policy") || ""
      expect(csp).toContain("default-src 'none'")
      expect(res.headers.get("x-frame-options")).toBe("DENY")
      expect(res.headers.get("cache-control")).toBe("no-store")
      const html = await res.text()
      expect(html).toContain("signed in")
      expect(html).not.toContain("<script")
    } finally {
      srv.close()
    }
  })
})
