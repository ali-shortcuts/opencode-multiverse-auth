import { expect, test } from "bun:test"
import { createToolReplayLedger } from "../src/core/tool-replay.mjs"

test("a reservation blocks racing requests, but an unissued result releases the key", () => {
  const ledger = createToolReplayLedger()
  const first = ledger.reserve("scope", "turn")
  expect(first.state).toBe("reserved")
  expect(ledger.reserve("scope", "turn").state).toBe("in-flight")
  first.finish(false)
  const retry = ledger.reserve("scope", "turn")
  first.finish(true) // late cleanup cannot take ownership from the retry
  expect(retry.state).toBe("reserved")
  expect(ledger.reserve("scope", "turn").state).toBe("in-flight")
  retry.finish(true)
  expect(ledger.reserve("scope", "turn").state).toBe("issued")
  expect(ledger.reserve("other-scope", "turn").state).toBe("reserved")
})

test("the ledger is bounded without forgetting in-flight or recently issued calls", () => {
  let now = 1
  const ledger = createToolReplayLedger({ capacity: 2, ttlMs: 100, now: () => now })
  const active = ledger.reserve("scope", "active")
  ledger.reserve("scope", "issued").finish(true)
  expect(ledger.reserve("scope", "extra").state).toBe("full")
  now = 101
  expect(ledger.reserve("scope", "issued").state).toBe("reserved")
  expect(ledger.reserve("scope", "active").state).toBe("in-flight")
  active.finish(false)
  expect(ledger.reserve("scope", "extra").state).toBe("reserved")
})
