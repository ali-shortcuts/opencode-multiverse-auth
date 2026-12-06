// test/orchestrator.test.mjs
//
// The state machine: fallback order, cancellation, idempotency, the
// challenge fail-closed rule, NEEDS_INPUT, headless mode, and the
// no-credential-in-any-state rule. All strategies are fakes; the probe
// is an injected function; nothing touches a network or a browser.

import { describe, expect, test } from "bun:test"

import { createOrchestrator } from "../src/auth/orchestrator.mjs"

const CANARY_REFRESH = "canary-refresh-token-value"
const CANARY_JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "canary", exp: 9999999999 })).toString("base64url")}.canary-signature`

function fakeStrategy(id, behaviour) {
  return {
    id,
    isSupported: behaviour.isSupported ?? (() => true),
    begin: behaviour.begin,
    onCapture: () => null,
    cancel: behaviour.cancel ?? (() => {})
  }
}

const okProbe = async () => ({ ok: true })

function providerWith(strategies, probe = okProbe) {
  return {
    id: "infinall",
    auth: { strategies, loginUrl: "https://app.infinall.ai/auth/login" },
    probe
  }
}

describe("orchestrator: fallback order", () => {
  test("tries strategies in the provider's declared order and stops at the first success", async () => {
    const tried = []
    const orchestrator = createOrchestrator({
      strategies: {
        "browser-oauth": fakeStrategy("browser-oauth", {
          isSupported: () => false,
          begin: async () => {
            tried.push("browser-oauth")
            throw new Error("must not run")
          }
        }),
        "browser-capture": fakeStrategy("browser-capture", {
          begin: async () => {
            tried.push("browser-capture")
            throw new Error("capture failed")
          }
        }),
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => {
            tried.push("manual-paste")
            return CANARY_REFRESH
          }
        })
      }
    })
    const result = await orchestrator.signIn(providerWith(["browser-oauth", "browser-capture", "manual-paste"]))
    expect(result.ok).toBe(true)
    expect(result.credential).toEqual({ kind: "refresh", value: CANARY_REFRESH })
    expect(tried).toEqual(["browser-capture", "manual-paste"])
  })

  test("a failing probe falls back to the next strategy", async () => {
    const orchestrator = createOrchestrator({
      strategies: {
        "browser-capture": fakeStrategy("browser-capture", {
          begin: async () => ({ kind: "access", value: CANARY_JWT })
        }),
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => CANARY_REFRESH
        })
      }
    })
    let calls = 0
    const probe = async (credential) => {
      calls += 1
      // The captured JWT is rejected; the pasted refresh is accepted.
      return credential.kind === "access" ? { ok: false, kind: "auth" } : { ok: true }
    }
    const result = await orchestrator.signIn(providerWith(["browser-capture", "manual-paste"], probe))
    expect(result.ok).toBe(true)
    expect(result.credential).toEqual({ kind: "refresh", value: CANARY_REFRESH })
    expect(calls).toBe(2)
  })

  test("when every strategy fails, the last failure is reported", async () => {
    const orchestrator = createOrchestrator({
      strategies: {
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => {
            throw new Error("paste exploded")
          }
        })
      }
    })
    const result = await orchestrator.signIn(providerWith(["manual-paste"]))
    expect(result.ok).toBe(false)
    expect(result.code).toBe("STRATEGY_FAILED")
    expect(result.state).toBe("error")
  })

  test("no supported strategy is a clean NO_STRATEGY failure", async () => {
    const orchestrator = createOrchestrator({
      strategies: {
        "browser-capture": fakeStrategy("browser-capture", {
          isSupported: () => false,
          begin: async () => ({ kind: "access", value: CANARY_JWT })
        })
      }
    })
    const result = await orchestrator.signIn(providerWith(["browser-capture"]))
    expect(result).toEqual({
      ok: false,
      code: "NO_STRATEGY",
      message: "No sign-in method is available for infinall. Paste the credential manually.",
      state: "error"
    })
  })
})

describe("orchestrator: challenge fails closed", () => {
  test("a challenge returns immediately and no later strategy is tried", async () => {
    const tried = []
    const orchestrator = createOrchestrator({
      strategies: {
        "browser-capture": fakeStrategy("browser-capture", {
          begin: async () => {
            tried.push("browser-capture")
            return { kind: "access", value: CANARY_JWT }
          }
        }),
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => {
            tried.push("manual-paste")
            return CANARY_REFRESH
          }
        })
      }
    })
    const probe = async () => ({ ok: false, kind: "challenge" })
    const result = await orchestrator.signIn(providerWith(["browser-capture", "manual-paste"], probe))
    expect(result.ok).toBe(false)
    expect(result.code).toBe("CHALLENGE")
    expect(result.state).toBe("challenge")
    expect(tried).toEqual(["browser-capture"])
  })
})

describe("orchestrator: manual paste and headless", () => {
  test("a strategy that needs input reports NEEDS_INPUT", async () => {
    const orchestrator = createOrchestrator({
      strategies: {
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => ({ needsInput: true })
        })
      }
    })
    const result = await orchestrator.signIn(providerWith(["manual-paste"]))
    expect(result.ok).toBe(false)
    expect(result.code).toBe("NEEDS_INPUT")
    expect(result.needsInput).toBe(true)
    expect(result.message).toContain("paste the credential")
  })

  test("headless mode skips browser strategies", async () => {
    const tried = []
    const orchestrator = createOrchestrator({
      strategies: {
        "browser-capture": fakeStrategy("browser-capture", {
          begin: async () => {
            tried.push("browser-capture")
            return { kind: "access", value: CANARY_JWT }
          }
        }),
        "env-file": fakeStrategy("env-file", {
          begin: async () => {
            tried.push("env-file")
            return CANARY_REFRESH
          }
        })
      }
    })
    const result = await orchestrator.signIn(providerWith(["browser-capture", "env-file"]), { headless: true })
    expect(result.ok).toBe(true)
    expect(tried).toEqual(["env-file"])
  })

  test("an invalid credential from a strategy falls back, and the bad value never appears in any state", async () => {
    const states = []
    const orchestrator = createOrchestrator({
      strategies: {
        "browser-capture": fakeStrategy("browser-capture", {
          // A name=value pair for another name: the normalizer refuses it.
          begin: async () => "other=canary-bad-value"
        }),
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => CANARY_REFRESH
        })
      }
    })
    const result = await orchestrator.signIn(providerWith(["browser-capture", "manual-paste"]), {
      onState: (event) => states.push(event)
    })
    expect(result.ok).toBe(true)
    expect(result.credential).toEqual({ kind: "refresh", value: CANARY_REFRESH })
    // The bad value never appears in any state transition or error.
    expect(JSON.stringify(states)).not.toContain("canary-bad-value")
    expect(states.some((s) => s.state === "fallback")).toBe(true)
  })
})

describe("orchestrator: cancellation and idempotency", () => {
  test("an aborted signal cancels the sign-in", async () => {
    let cancelCalled = false
    const orchestrator = createOrchestrator({
      strategies: {
        "browser-capture": fakeStrategy("browser-capture", {
          begin: async ({ signal }) => {
            await new Promise((resolve) => {
              signal.addEventListener("abort", resolve, { once: true })
            })
            const error = new Error("Sign-in was cancelled.")
            error.code = "CANCELLED"
            throw error
          },
          cancel: () => {
            cancelCalled = true
          }
        })
      }
    })
    const controller = new AbortController()
    const attempt = orchestrator.signIn(providerWith(["browser-capture"]), { signal: controller.signal })
    controller.abort()
    const result = await attempt
    expect(result.code).toBe("CANCELLED")
    expect(result.state).toBe("cancelled")
    expect(cancelCalled).toBe(true)
  })

  test("a second signIn while one is in flight returns the same promise", async () => {
    let begins = 0
    const orchestrator = createOrchestrator({
      strategies: {
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => {
            begins += 1
            await new Promise((resolve) => setTimeout(resolve, 20))
            return CANARY_REFRESH
          }
        })
      }
    })
    const provider = providerWith(["manual-paste"])
    const first = orchestrator.signIn(provider)
    const second = orchestrator.signIn(provider)
    expect(second).toBe(first)
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(a.ok).toBe(true)
    expect(begins).toBe(1)
  })

  test("onState sees every transition, and never a credential", async () => {
    const states = []
    const orchestrator = createOrchestrator({
      strategies: {
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => CANARY_REFRESH
        })
      }
    })
    const result = await orchestrator.signIn(providerWith(["manual-paste"]), {
      onState: (event) => states.push(event)
    })
    expect(result.ok).toBe(true)
    expect(states.map((s) => s.state)).toEqual(["selecting", "launching", "validating", "persisting", "ready"])
    expect(JSON.stringify(states)).not.toContain(CANARY_REFRESH)
    expect(states.every((s) => s.provider === "infinall")).toBe(true)
  })
})

describe("orchestrator: persist and status", () => {
  test("a validated credential is persisted, and the probe may transform it", async () => {
    const persisted = []
    const minted = { kind: "cookie", value: "base64-canary-minted" }
    const orchestrator = createOrchestrator({
      strategies: {
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => "canary@example.com:canary-password"
        })
      },
      persist: async (credential, ctx) => persisted.push([credential, ctx])
    })
    const probe = async () => ({ ok: true, credential: minted })
    const result = await orchestrator.signIn(
      { id: "arena", auth: { strategies: ["manual-paste"] }, probe },
      {}
    )
    expect(result.ok).toBe(true)
    expect(result.credential).toEqual(minted)
    expect(result.lastVerifiedAt).toBeGreaterThan(0)
    expect(persisted).toEqual([[minted, { provider: "arena" }]])
  })

  test("status reports the last sign-in, and signOut clears it", async () => {
    const orchestrator = createOrchestrator({
      strategies: {
        "manual-paste": fakeStrategy("manual-paste", {
          begin: async () => CANARY_REFRESH
        })
      }
    })
    const provider = providerWith(["manual-paste"])
    expect(orchestrator.status("infinall")).toEqual({
      provider: "infinall",
      state: "idle",
      signedIn: false,
      lastVerifiedAt: 0,
      kind: ""
    })
    const result = await orchestrator.signIn(provider)
    expect(result.ok).toBe(true)
    const after = orchestrator.status("infinall")
    expect(after.state).toBe("ready")
    expect(after.signedIn).toBe(true)
    expect(after.lastVerifiedAt).toBeGreaterThan(0)
    expect(after.kind).toBe("refresh")
    const out = await orchestrator.signOut("infinall", { forget: async () => true })
    expect(out).toEqual({ ok: true, forgotten: true, state: "idle" })
    expect(orchestrator.status("infinall").signedIn).toBe(false)
  })

  test("status reports a captured credential from the vault even without a sign-in", () => {
    const orchestrator = createOrchestrator({ strategies: {} })
    const status = orchestrator.status("infinall", { hasCaptured: true })
    expect(status.signedIn).toBe(true)
    expect(status.state).toBe("idle")
  })
})
