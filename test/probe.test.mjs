// test/probe.test.mjs
//
// The adapter probes: one lightweight request that proves a credential
// authenticates, with a challenge page failing closed. All fetches are
// injected fakes — no network, no real credentials. A canary value is
// used as the credential; no test asserts on it appearing in an error.

import { describe, expect, test } from "bun:test"

import { infinallAdapter } from "../src/adapters/infinall.mjs"
import { arenaAdapter } from "../src/adapters/arena.mjs"

const CANARY_REFRESH = "canary-refresh-token-value"
const CANARY_JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "canary", exp: 9999999999 })).toString("base64url")}.canary-signature`
const CANARY_COOKIE = "base64-canary-session-value"

function fakeResponse({ status = 200, body = "", contentType = "application/json", setCookie = "" }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => {
        const lower = String(name).toLowerCase()
        if (lower === "content-type") return contentType
        if (lower === "set-cookie") return setCookie
        return null
      }
    },
    text: async () => body
  }
}

describe("probe: Infinall", () => {
  test("a refresh credential that exchanges is accepted", async () => {
    const seen = []
    const fetchFn = async (url, init) => {
      seen.push([url, init])
      return fakeResponse({ body: JSON.stringify({ data: { accessToken: CANARY_JWT } }) })
    }
    const result = await infinallAdapter.probeCredential(
      { kind: "refresh", value: CANARY_REFRESH },
      { fetch: fetchFn }
    )
    expect(result).toEqual({ ok: true, credential: { kind: "refresh", value: CANARY_REFRESH } })
    expect(String(seen[0][0])).toBe("https://api.infinall.ai/api/v1/auth/refresh")
    expect(seen[0][1].method).toBe("POST")
    expect(seen[0][1].headers.get("cookie")).toBe(`refresh_token=${CANARY_REFRESH}`)
  })

  test("a rotated refresh token is returned, not the pasted one", async () => {
    const fetchFn = async () =>
      fakeResponse({
        body: JSON.stringify({ data: { accessToken: CANARY_JWT } }),
        setCookie: "refresh_token=canary-rotated; Path=/; HttpOnly"
      })
    const result = await infinallAdapter.probeCredential(
      { kind: "refresh", value: CANARY_REFRESH },
      { fetch: fetchFn }
    )
    expect(result).toEqual({ ok: true, credential: { kind: "refresh", value: "canary-rotated" } })
  })

  test("a 401 is an auth failure", async () => {
    const fetchFn = async () => fakeResponse({ status: 401, body: JSON.stringify({ error: "unauthorized" }) })
    expect(
      await infinallAdapter.probeCredential({ kind: "refresh", value: CANARY_REFRESH }, { fetch: fetchFn })
    ).toEqual({ ok: false, kind: "auth" })
  })

  test("an HTML challenge page fails closed", async () => {
    const fetchFn = async () =>
      fakeResponse({ status: 403, body: "<html>Just a moment… Cloudflare</html>", contentType: "text/html" })
    expect(
      await infinallAdapter.probeCredential({ kind: "refresh", value: CANARY_REFRESH }, { fetch: fetchFn })
    ).toEqual({ ok: false, kind: "challenge" })
  })

  test("a bare-JWT access credential is accepted without a network call", async () => {
    let calls = 0
    const fetchFn = async () => {
      calls += 1
      return fakeResponse({ body: "{}" })
    }
    const result = await infinallAdapter.probeCredential(
      { kind: "access", value: CANARY_JWT },
      { fetch: fetchFn }
    )
    expect(result).toEqual({ ok: true, credential: { kind: "access", value: CANARY_JWT } })
    expect(calls).toBe(0)
  })

  test("a network error is a probe error, not a success", async () => {
    const fetchFn = async () => {
      throw new Error("socket hang up")
    }
    expect(
      await infinallAdapter.probeCredential({ kind: "refresh", value: CANARY_REFRESH }, { fetch: fetchFn })
    ).toEqual({ ok: false, kind: "error" })
  })
})

describe("probe: Arena", () => {
  test("a cookie credential that fetches the catalogue is accepted", async () => {
    const seen = []
    const fetchFn = async (url, init) => {
      seen.push([url, init])
      return fakeResponse({ body: JSON.stringify({ models: [] }) })
    }
    const result = await arenaAdapter.probeCredential(
      { kind: "cookie", value: CANARY_COOKIE },
      { fetch: fetchFn }
    )
    expect(result).toEqual({ ok: true, credential: { kind: "cookie", value: CANARY_COOKIE } })
    expect(String(seen[0][0])).toBe("https://arena.ai/nextjs-api/model-catalog")
    expect(seen[0][1].headers.get("cookie")).toContain(`arena-auth-prod-v1=${CANARY_COOKIE}`)
  })

  test("a 401 on the catalogue is an auth failure", async () => {
    const fetchFn = async () => fakeResponse({ status: 401, body: JSON.stringify({ message: "User not found" }) })
    expect(
      await arenaAdapter.probeCredential({ kind: "cookie", value: CANARY_COOKIE }, { fetch: fetchFn })
    ).toEqual({ ok: false, kind: "auth" })
  })

  test("an HTML challenge page fails closed", async () => {
    const fetchFn = async () =>
      fakeResponse({ status: 403, body: "<html>Just a moment… Cloudflare</html>", contentType: "text/html" })
    expect(
      await arenaAdapter.probeCredential({ kind: "cookie", value: CANARY_COOKIE }, { fetch: fetchFn })
    ).toEqual({ ok: false, kind: "challenge" })
  })

  test("an email credential signs in and returns the minted session, not the password", async () => {
    const seen = []
    const fetchFn = async (url, init) => {
      seen.push([url, init])
      return fakeResponse({
        body: JSON.stringify({ success: true, user: { emailConfirmed: true } }),
        setCookie: "arena-auth-prod-v1=base64-canary-minted; Path=/; HttpOnly"
      })
    }
    const result = await arenaAdapter.probeCredential(
      { kind: "email", value: "canary@example.com:canary-password", email: "canary@example.com", password: "canary-password" },
      { fetch: fetchFn }
    )
    expect(result).toEqual({ ok: true, credential: { kind: "cookie", value: "base64-canary-minted" } })
    expect(String(seen[0][0])).toBe("https://arena.ai/nextjs-api/sign-in/email")
    const body = JSON.parse(seen[0][1].body)
    expect(body.email).toBe("canary@example.com")
    expect(JSON.stringify(result)).not.toContain("canary-password")
  })

  test("a chunked session cookie is joined in order", async () => {
    const fetchFn = async () =>
      fakeResponse({
        body: JSON.stringify({ success: true }),
        setCookie:
          "arena-auth-prod-v1.1=session-value; Path=/; HttpOnly, arena-auth-prod-v1.0=base64-canary-; Path=/; HttpOnly"
      })
    const result = await arenaAdapter.probeCredential(
      { kind: "email", value: "canary@example.com:canary-password", email: "canary@example.com", password: "canary-password" },
      { fetch: fetchFn }
    )
    expect(result).toEqual({ ok: true, credential: { kind: "cookie", value: "base64-canary-session-value" } })
  })

  test("an email that needs verification is a challenge, not an auth failure", async () => {
    const fetchFn = async () =>
      fakeResponse({ status: 400, body: JSON.stringify({ success: false, requiresVerification: true }) })
    expect(
      await arenaAdapter.probeCredential(
        { kind: "email", value: "canary@example.com:canary-password", email: "canary@example.com", password: "canary-password" },
        { fetch: fetchFn }
      )
    ).toEqual({ ok: false, kind: "challenge" })
  })

  test("a wrong password is an auth failure", async () => {
    const fetchFn = async () =>
      fakeResponse({ status: 401, body: JSON.stringify({ success: false, error: "Invalid credentials" }) })
    expect(
      await arenaAdapter.probeCredential(
        { kind: "email", value: "canary@example.com:wrong-password", email: "canary@example.com", password: "wrong-password" },
        { fetch: fetchFn }
      )
    ).toEqual({ ok: false, kind: "auth" })
  })
})
