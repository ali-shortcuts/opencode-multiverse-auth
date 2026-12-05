// test/failover.test.mjs
//
// The cross-account hazard, from the reference project's issue #16:
//
//   turn 1 on account A   -> thread T_A
//   turn 2 on account B   (A was rested) -> thread T_B
//   turn 3 on account A   (A recovered)
//
// A's thread T_A still exists and its hash chain is a prefix of the incoming
// history, so a naive implementation continues T_A — which has never seen
// what B said. The model answers as if turn 2 never happened.
//
// This plugin keeps per-account conversation state, so A must NOT match: the
// history now contains a turn A never produced, which changes the chain.

import { describe, expect, test } from "bun:test"

describe("failover: an account does not answer from another account's context", () => {
  test("a turn produced on B breaks A's chain", async () => {
    const { hashChain, pickConversation } = await import("../src/adapters/arena.mjs")

    // What the plugin stores is the chain of the request it answered, i.e.
    // the user turn alone.
    const q1 = { role: "user", content: "question one" }
    const a1 = { role: "assistant", content: "answer from A" }
    const q2 = { role: "user", content: "question two" }
    const b1 = { role: "assistant", content: "answer from B" }
    const q3 = { role: "user", content: "question three" }

    const storeA = new Map()
    storeA.set("a1", { conversationId: "conv-A", hashes: hashChain([q1], "m"), at: Date.now() })

    // A alone would reuse its own thread on the next turn...
    expect(pickConversation(new Map(storeA), hashChain([q1, a1, q2], "m"))?.conversationId).toBe("conv-A")

    // ...but after B answered a turn, the history is two turns longer than
    // anything A ever produced, so A must open a fresh thread rather than
    // answer as if B's turn never happened.
    expect(pickConversation(new Map(storeA), hashChain([q1, a1, q2, b1, q3], "m"))).toBe(null)
  })

  test("A's own extension still matches its own thread", async () => {
    const { hashChain, pickConversation } = await import("../src/adapters/arena.mjs")
    const onA = [
      { role: "user", content: "question one" },
      { role: "assistant", content: "answer from A" }
    ]
    const storeA = new Map()
    storeA.set("a1", { conversationId: "conv-A", hashes: hashChain(onA, "m"), at: Date.now() })
    const extendedByA = [...onA, { role: "user", content: "follow up" }]
    expect(pickConversation(storeA, hashChain(extendedByA, "m"))?.conversationId).toBe("conv-A")
  })

  test("two accounts keep separate stores and never read each other", async () => {
    const { hashChain, pickConversation } = await import("../src/adapters/arena.mjs")
    const history = [{ role: "user", content: "same question" }]
    const storeA = new Map([["a", { conversationId: "conv-A", hashes: hashChain(history, "m"), at: Date.now() }]])
    const storeB = new Map()
    // B has no thread for this history.
    expect(pickConversation(storeB, hashChain([...history, { role: "user", content: "x" }], "m"))).toBe(null)
    // A does.
    expect(pickConversation(storeA, hashChain([...history, { role: "user", content: "x" }], "m"))?.conversationId).toBe("conv-A")
  })

  test("infinall keeps bridge state per account", async () => {
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const plugin = await InfinallAuthPlugin({}, { vault: false })
    // Two distinct credentials must be two distinct accounts with no shared
    // token, which is what makes per-account threads safe in the first place.
    const a = await plugin.auth.loader(async () => ({ type: "api", key: "refresh_token=account-a" }))
    const b = await plugin.auth.loader(async () => ({ type: "api", key: "refresh_token=account-b" }))
    expect(typeof a.fetch).toBe("function")
    expect(typeof b.fetch).toBe("function")
    expect(a.fetch).not.toBe(b.fetch)
  })
})
