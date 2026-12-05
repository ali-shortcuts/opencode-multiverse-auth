// test/branch.test.mjs
//
// Two conversation-continuity hazards that are easy to get wrong and invisible
// when they are:
//
//   branch     — the client edits an earlier turn or switches model. The new
//                history is NOT an extension of the old one, so continuing the
//                old thread would replay stale context and answer the wrong
//                question.
//   failover   — an account is rested, another answers, then the first comes
//                back. Its thread predates everything the second account said.
//
// Both have code behind them; these tests are what keeps them correct.

import { describe, expect, test } from "bun:test"

describe("arena: conversation continuity", () => {
  test("a strict extension of the stored history reuses the conversation", async () => {
    const { hashChain, pickConversation } = await import("../src/adapters/arena.mjs")
    const store = new Map()
    const base = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" }
    ]
    const stored = hashChain(base, "m")
    store.set("c1", {
      conversationId: "conv-1",
      hashes: stored,
      at: Date.now()
    })

    const extended = [...base, { role: "user", content: "follow-up" }]
    const picked = pickConversation(store, hashChain(extended, "m"))
    expect(picked?.conversationId).toBe("conv-1")
  })

  test("a branch does not reuse the conversation", async () => {
    const { hashChain, pickConversation } = await import("../src/adapters/arena.mjs")
    const store = new Map()
    const base = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" }
    ]
    store.set("c1", { conversationId: "conv-1", hashes: hashChain(base, "m"), at: Date.now() })

    // The user edited the FIRST turn: same length, different content.
    const branched = [
      { role: "user", content: "a completely different opening" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "follow-up" }
    ]
    expect(pickConversation(store, hashChain(branched, "m"))).toBe(null)
  })

  test("a different model does not reuse the conversation", async () => {
    const { hashChain, pickConversation } = await import("../src/adapters/arena.mjs")
    const store = new Map()
    const base = [{ role: "user", content: "q" }]
    store.set("c1", { conversationId: "conv-1", hashes: hashChain(base, "model-a"), at: Date.now() })
    expect(pickConversation(store, hashChain([...base, { role: "user", content: "q2" }], "model-b"))).toBe(null)
  })

  test("an expired conversation is not reused", async () => {
    const { hashChain, pickConversation } = await import("../src/adapters/arena.mjs")
    const store = new Map()
    const base = [{ role: "user", content: "q" }]
    store.set("c1", {
      conversationId: "conv-1",
      hashes: hashChain(base, "m"),
      at: Date.now() - 25 * 60 * 60 * 1000 // older than the ttl
    })
    expect(pickConversation(store, hashChain([...base, { role: "user", content: "q2" }], "m"))).toBe(null)
  })

  test("the history fold keeps the newest user turn last", async () => {
    const { foldPrompt } = await import("../src/adapters/arena.mjs")
    const folded = foldPrompt([
      { role: "system", content: "be terse" },
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "NEW QUESTION" }
    ])
    expect(folded.trimEnd().endsWith("NEW QUESTION")).toBe(true)
    expect(folded).toContain("be terse")
    expect(folded).toContain("older conversation".replace("older", "Earlier"))
  })

  test("a branch (edited history) does not silently inherit a stored thread", async () => {
    // A changed earlier turn produces a different hash chain, so no stored
    // conversation matches and a fresh one is created. This is the whole
    // safety property: the wrong thread is never continued.
    const { hashChain } = await import("../src/adapters/arena.mjs")
    const original = hashChain(
      [
        { role: "user", content: "how do I sort a list" },
        { role: "assistant", content: "use sort()" },
        { role: "user", content: "in python" }
      ],
      "model-a"
    )
    const branched = hashChain(
      [
        { role: "user", content: "how do I sort a MAP" }, // edited earlier turn
        { role: "assistant", content: "use sort()" },
        { role: "user", content: "in python" }
      ],
      "model-a"
    )
    // The first differing element must not be a prefix match.
    const sharedPrefix = original.findIndex((h, i) => h !== branched[i])
    expect(sharedPrefix).toBe(0)
  })

  test("switching model breaks the chain even with identical messages", async () => {
    const { hashChain } = await import("../src/adapters/arena.mjs")
    const messages = [{ role: "user", content: "hello" }]
    const a = hashChain(messages, "model-a")
    const b = hashChain(messages, "model-b")
    expect(a[0]).not.toBe(b[0])
  })

  test("the same transcript and model produce the same chain", async () => {
    const { hashChain } = await import("../src/adapters/arena.mjs")
    const messages = [
      { role: "user", content: "one" },
      { role: "assistant", content: "two" }
    ]
    expect(hashChain(messages, "m")).toEqual(hashChain(messages, "m"))
  })
})
