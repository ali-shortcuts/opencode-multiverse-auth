// test/normalize.test.mjs
//
// Every accepted credential shape canonicalises to one AuthCredential, and
// anything else is refused with a safe error that never contains the input.
// The canary value is used as the input throughout; no test asserts on it
// appearing anywhere in an error message.

import { describe, expect, test } from "bun:test"

import { normalizeCredential, safeNormalize } from "../src/auth/normalize.mjs"

const CANARY_REFRESH = "canary-refresh-token-value"
const CANARY_JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "canary", exp: 9999999999 })).toString("base64url")}.canary-signature`
const CANARY_COOKIE = "base64-canary-session-value"

describe("normalize: Infinall", () => {
  test("a bare JWT is a direct access credential", () => {
    expect(normalizeCredential("infinall", CANARY_JWT)).toEqual({ kind: "access", value: CANARY_JWT })
  })

  test("a bare refresh token is a refresh credential", () => {
    expect(normalizeCredential("infinall", CANARY_REFRESH)).toEqual({ kind: "refresh", value: CANARY_REFRESH })
  })

  test("a Cookie header yields the refresh token", () => {
    expect(normalizeCredential("infinall", `refresh_token=${CANARY_REFRESH}; Path=/; HttpOnly`)).toEqual({
      kind: "refresh",
      value: CANARY_REFRESH
    })
  })

  test("credential.json yields the refresh token", () => {
    expect(
      normalizeCredential("infinall", JSON.stringify({ cookies: [{ name: "refresh_token", value: CANARY_REFRESH }] }))
    ).toEqual({ kind: "refresh", value: CANARY_REFRESH })
    expect(
      normalizeCredential("infinall", JSON.stringify([{ name: "refresh_token", value: CANARY_REFRESH }]))
    ).toEqual({ kind: "refresh", value: CANARY_REFRESH })
  })

  test("whitespace and quotes are tolerated", () => {
    expect(normalizeCredential("infinall", `  refresh_token=${CANARY_REFRESH}  `)).toEqual({
      kind: "refresh",
      value: CANARY_REFRESH
    })
  })

  test("an opaque bare string is accepted as a refresh credential — the probe rejects it", () => {
    // A refresh token has no verifiable shape, so the normaliser cannot
    // tell a real token from garbage: that is the probe's job, not this
    // layer's. What is refused is a value that parses as something else.
    expect(normalizeCredential("infinall", "not a credential at all")).toEqual({
      kind: "refresh",
      value: "not a credential at all"
    })
    expect(() => normalizeCredential("infinall", "")).toThrow()
    expect(() => normalizeCredential("infinall", "other=zzz")).toThrow()
    expect(() => normalizeCredential("infinall", JSON.stringify({ other: "zzz" }))).toThrow()
  })
})

describe("normalize: Arena", () => {
  test("email:password is an email credential", () => {
    expect(normalizeCredential("arena", "canary@example.com:canary-password")).toEqual({
      kind: "email",
      value: "canary@example.com:canary-password",
      email: "canary@example.com",
      password: "canary-password"
    })
  })

  test("a bare base64 session is a cookie credential", () => {
    expect(normalizeCredential("arena", CANARY_COOKIE)).toEqual({ kind: "cookie", value: CANARY_COOKIE })
  })

  test("a Cookie header with chunked values is joined", () => {
    const joined = normalizeCredential(
      "arena",
      "arena-auth-prod-v1.0=base64-canary-; arena-auth-prod-v1.1=session-value"
    )
    expect(joined).toEqual({ kind: "cookie", value: "base64-canary-session-value" })
  })

  test("a JSON cookie export is accepted", () => {
    expect(
      normalizeCredential(
        "arena",
        JSON.stringify([{ name: "arena-auth-prod-v1", value: CANARY_COOKIE }])
      )
    ).toEqual({ kind: "cookie", value: CANARY_COOKIE })
  })

  test("an opaque bare string is accepted as a cookie credential — the probe rejects it", () => {
    // The Arena session cookie is opaque base64; the normaliser cannot
    // tell a real session from garbage, so it accepts any non-empty value
    // and lets the probe reject it.
    expect(normalizeCredential("arena", "hello world")).toEqual({ kind: "cookie", value: "hello world" })
    expect(() => normalizeCredential("arena", "")).toThrow()
  })
})

describe("normalize: captured and OAuth shapes", () => {
  test("an already-canonical credential passes through", () => {
    expect(normalizeCredential("infinall", { kind: "refresh", value: CANARY_REFRESH })).toEqual({
      kind: "refresh",
      value: CANARY_REFRESH
    })
  })

  test("a minted access token becomes an access credential", () => {
    expect(normalizeCredential("infinall", { accessToken: CANARY_JWT })).toEqual({
      kind: "access",
      value: CANARY_JWT
    })
    expect(normalizeCredential("infinall", { token: CANARY_JWT })).toEqual({
      kind: "access",
      value: CANARY_JWT
    })
  })

  test("an OAuth token response becomes an oauth credential", () => {
    const out = normalizeCredential("infinall", {
      access_token: CANARY_JWT,
      refresh_token: CANARY_REFRESH,
      expires_in: 3600
    })
    expect(out.kind).toBe("oauth")
    expect(out.value).toBe(CANARY_JWT)
    expect(out.refresh).toBe(CANARY_REFRESH)
    expect(out.expiresAt).toBeGreaterThan(Date.now())
  })

  test("an unknown provider is refused", () => {
    expect(() => normalizeCredential("nowhere", CANARY_REFRESH)).toThrow()
  })
})

describe("normalize: safe errors never contain the input", () => {
  test("safeNormalize reports the failure without the value", () => {
    const result = safeNormalize("infinall", `other=${CANARY_REFRESH}`)
    expect(result.ok).toBe(false)
    expect(result.code).toBe("INVALID_CREDENTIAL")
    expect(result.message).not.toContain(CANARY_REFRESH)
  })

  test("a throwing normalize never leaks the input either", () => {
    try {
      normalizeCredential("nowhere", `other=${CANARY_REFRESH}`)
      expect.unreachable()
    } catch (error) {
      expect(String(error?.message || "")).not.toContain(CANARY_REFRESH)
    }
    try {
      normalizeCredential("infinall", JSON.stringify({ other: CANARY_REFRESH }))
      expect.unreachable()
    } catch (error) {
      expect(String(error?.message || "")).not.toContain(CANARY_REFRESH)
    }
  })
})
