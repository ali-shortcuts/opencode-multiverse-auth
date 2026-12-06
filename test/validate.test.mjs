// test/validate.test.mjs
//
// The validation layer: one probe, classified honestly. A credential that
// authenticates passes; an HTML login page, a challenge page or a 401
// fails closed with a stable code; a probe body never appears in any
// result. All probes here are injected fakes — no network, no credentials.

import { describe, expect, test } from "bun:test"

import { validateCredential, isLoginOrChallengePage } from "../src/auth/validate.mjs"

const CREDENTIAL = { kind: "refresh", value: "canary-refresh" }

describe("validate: challenge detection", () => {
  test("a JSON response is not a page", () => {
    expect(isLoginOrChallengePage({ status: 200, contentType: "application/json", body: "{}" })).toEqual({
      html: false,
      challenge: false
    })
  })

  test("an HTML Cloudflare page is a challenge", () => {
    expect(
      isLoginOrChallengePage({
        status: 403,
        contentType: "text/html; charset=utf-8",
        body: "<html>Just a moment… Cloudflare</html>"
      })
    ).toEqual({ html: true, challenge: true })
  })

  test("an HTML login page is a challenge even on 200", () => {
    expect(
      isLoginOrChallengePage({
        status: 200,
        contentType: "text/html",
        body: "<form>Sign in to continue</form>"
      })
    ).toEqual({ html: true, challenge: true })
  })

  test("an HTML page with no marker is still HTML, just not a challenge", () => {
    expect(
      isLoginOrChallengePage({ status: 200, contentType: "text/html", body: "<html><body>hi</body></html>" })
    ).toEqual({ html: true, challenge: false })
  })
})

describe("validate: credential validation", () => {
  test("a passing probe returns the credential and a verified time", async () => {
    const result = await validateCredential(CREDENTIAL, {
      probe: async () => ({ ok: true })
    })
    expect(result.ok).toBe(true)
    expect(result.credential).toEqual(CREDENTIAL)
    expect(result.lastVerifiedAt).toBeGreaterThan(0)
  })

  test("a probe may transform the credential (email sign-in mints a cookie)", async () => {
    const minted = { kind: "cookie", value: "base64-canary-minted" }
    const result = await validateCredential(
      { kind: "email", value: "canary@example.com:canary-password" },
      { probe: async () => ({ ok: true, credential: minted }) }
    )
    expect(result.ok).toBe(true)
    expect(result.credential).toEqual(minted)
  })

  test("an auth failure fails closed with AUTH_FAILED", async () => {
    const result = await validateCredential(CREDENTIAL, {
      probe: async () => ({ ok: false, kind: "auth" })
    })
    expect(result).toEqual({
      ok: false,
      code: "AUTH_FAILED",
      message: "The credential was rejected. Sign in again with a fresh one."
    })
  })

  test("a challenge fails closed with CHALLENGE", async () => {
    const result = await validateCredential(CREDENTIAL, {
      probe: async () => ({ ok: false, kind: "challenge" })
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("CHALLENGE")
    expect(result.message).toContain("extra verification")
  })

  test("a probe error fails closed with PROBE_FAILED and a scrubbed message", async () => {
    const result = await validateCredential(CREDENTIAL, {
      probe: async () => ({ ok: false, kind: "error", message: "upstream said no" })
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("PROBE_FAILED")
    expect(result.message).toBe("upstream said no")
  })

  test("a throwing probe fails closed", async () => {
    const result = await validateCredential(CREDENTIAL, {
      probe: async () => {
        throw new Error("socket hang up")
      }
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe("PROBE_FAILED")
  })

  test("a probe body never appears in the result", async () => {
    const canary = "canary-probe-body-secret"
    // The probe returns an extra `body` field (a raw upstream body) and a
    // message carrying a JWT-shaped secret: neither may reach the result.
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "canary" })).toString("base64url")}.canary-signature`
    const result = await validateCredential(CREDENTIAL, {
      probe: async () => ({
        ok: false,
        kind: "error",
        message: `upstream error with ${jwt}`,
        body: canary
      })
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain(canary)
    expect(JSON.stringify(result)).not.toContain(jwt)
  })

  test("an aborted signal cancels before and after the probe", async () => {
    const controller = new AbortController()
    controller.abort()
    const before = await validateCredential(CREDENTIAL, {
      signal: controller.signal,
      probe: async () => ({ ok: true })
    })
    expect(before).toEqual({ ok: false, code: "CANCELLED", message: "Sign-in was cancelled." })

    const late = new AbortController()
    const after = await validateCredential(CREDENTIAL, {
      signal: late.signal,
      probe: async () => {
        late.abort()
        return { ok: true }
      }
    })
    expect(after.code).toBe("CANCELLED")
  })
})
