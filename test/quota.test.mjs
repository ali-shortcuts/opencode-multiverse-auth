// test/quota.test.mjs
//
// The pseudo-200: upstream answers 200 OK, streams a normal-looking turn, and
// the "answer" is a notice saying you have run out. magpie trusts the status,
// so it records a healthy account and a successful turn, and the agent builds
// on a refusal as if it were the model's reply.
//
// These tests pin both halves of the fix: a refusal is classified (and never
// delivered as content), and it leaves the plugin as a real 429 with a reset
// time magpie can rest the account on.

import { describe, expect, test } from "bun:test"

import { classify, resetFrom, asRateLimit } from "../src/core/quota.mjs"

describe("quota: recognising a refusal", () => {
  test("the canonical notices are caught", () => {
    const notices = [
      "You have reached your daily message limit.",
      "You've hit your limit for today.",
      "Quota exceeded.",
      "You are out of messages today.",
      "Your message limit has been reached.",
      "No messages remaining today.",
      "Rate limit reached, try again in 30 minutes.",
      "Too many requests.",
      "Please wait 60 seconds before trying again."
    ]
    for (const notice of notices) {
      expect({ notice, denial: classify(notice).denial }).toEqual({ notice, denial: true })
    }
  })

  test("a real answer is not mistaken for a notice", () => {
    const answers = [
      "Sure — here is the function you asked for.",
      "The bug is on line 42: you dereference the pointer before the null check.",
      "I rewrote the parser so it tolerates both shapes.",
      "Done."
    ]
    for (const answer of answers) {
      expect({ answer, denial: classify(answer).denial }).toEqual({ answer, denial: false })
    }
  })

  test("prose that merely mentions limits is allowed through", () => {
    const prose =
      "The monthly quota system works like this: your plan defines a message " +
      "limit, and when you reach it the reset happens at the start of the next " +
      "billing period. Here is how to check your remaining allowance in the UI."
    expect(classify(prose).denial).toBe(false)
  })

  test("a refusal at the very start of a long reply is still caught", () => {
    const text =
      "You have reached your limit. " + "Here is a long trailing explanation ".repeat(20)
    expect(classify(text).denial).toBe(true)
  })

  test("empty and non-string input is not a denial", () => {
    expect(classify("").denial).toBe(false)
    expect(classify(null).denial).toBe(false)
    expect(classify(undefined).denial).toBe(false)
  })

  test("the matched excerpt is short and safe to log", () => {
    const hit = classify("You have reached your daily limit.\nSecond line that should not appear.")
    expect(hit.matched.length).toBeLessThanOrEqual(160)
    expect(hit.matched).not.toContain("Second line")
  })
})

describe("quota: reset time", () => {
  const now = Date.UTC(2026, 0, 15, 10, 0, 0)

  test("relative hours", () => {
    expect(resetFrom("quota resets in 4 hours", { now })).toBe(now + 4 * 3_600_000)
  })

  test("relative minutes and seconds", () => {
    expect(resetFrom("try again in 30 minutes", { now })).toBe(now + 30 * 60_000)
    expect(resetFrom("try again in 45 seconds", { now })).toBe(now + 45_000)
    expect(resetFrom("resets in 2h", { now })).toBe(now + 2 * 3_600_000)
  })

  test("a clock time later today", () => {
    const at = resetFrom("resets at 14:30", { now })
    const d = new Date(at)
    // "resets at 14:30" is a wall-clock time in the user's own timezone, so
    // the assertion must read it back in local time: asserting UTC hours
    // only holds when the runner's TZ is UTC and fails everywhere else
    // (the +0430 runner saw 10:00 UTC for a 14:30 local reset).
    expect(d.getHours()).toBe(14)
    expect(d.getMinutes()).toBe(30)
    expect(at).toBeGreaterThan(now)
  })

  test("a clock time already past belongs to tomorrow", () => {
    const at = resetFrom("resets at 09:00", { now })
    const d = new Date(at)
    // Same wall-clock rule as above: 09:00 is already past at 10:00, so the
    // reset is tomorrow's 09:00 local time — between 0 and 24 h away. The
    // old "> 20 h" bound only held in UTC (in +0430 it is 18.5 h).
    expect(at).toBeGreaterThan(now)
    expect(d.getHours()).toBe(9)
    expect(d.getMinutes()).toBe(0)
    expect(at - now).toBeLessThanOrEqual(24 * 3_600_000)
  })

  test("tomorrow", () => {
    expect(resetFrom("you can chat again tomorrow", { now })).toBe(now + 86_400_000)
  })

  test("no reset time is invented when none is given", () => {
    expect(resetFrom("quota exceeded", { now })).toBe(null)
    expect(resetFrom("", { now })).toBe(null)
  })
})

describe("quota: the 429 magpie receives", () => {
  const now = Date.UTC(2026, 0, 15, 10, 0, 0)

  test("status, retry-after and a readable reset instant", () => {
    const hit = classify("You have reached your limit. Try again in 2 hours.")
    const limit = asRateLimit(hit, { label: "Infinall", now })
    expect(limit.status).toBe(429)
    expect(limit.retryAfter).toBe(2 * 3600)
    expect(limit.body.error.type).toBe("rate_limit_error")
    expect(limit.body.error.code).toBe("quota_exhausted")
    expect(new Date(limit.body.error.reset_at).getTime()).toBe(now + 2 * 3_600_000)
  })

  test("a notice with no time still produces a usable 429, without pretending to know when", () => {
    const limit = asRateLimit(classify("Quota exceeded."), { label: "Arena", now })
    expect(limit.status).toBe(429)
    expect(limit.retryAfter).toBe(null)
    expect(limit.body.error.reset_at).toBe(null)
    expect(limit.body.error.message).toContain("No reset time")
  })

  test("the message names the lane so the log is actionable", () => {
    const limit = asRateLimit(classify("Quota exceeded."), { label: "Infinall", now })
    expect(limit.body.error.message).toContain("Infinall")
  })
})

// --- end to end, through the real lane -------------------------------------

function sseResponse(lines) {
  const enc = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(lines.join("\n\n") + "\n\n"))
        c.close()
      }
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  )
}

async function lane({ chatBody, events }) {
  const { InfinallAuthPlugin } = await import("../index.mjs")
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname.endsWith("/auth/refresh")) {
        return new Response(JSON.stringify({ data: { accessToken: "acc" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (u.pathname.endsWith("/chat/api/chat")) {
        return new Response(JSON.stringify({ run_id: "r1" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
      if (u.pathname.includes("/events")) return sseResponse(events)
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    }
  })
  const origin = String(server.url).replace(/\/$/, "")
  const plugin = await InfinallAuthPlugin({}, { apiBase: `${origin}/api/v1`, vault: false })
  const opts = await plugin.auth.loader(async () => ({ type: "api", key: "refresh_token=t" }))
  const res = await opts.fetch(`${origin}/api/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", stream: true, messages: [{ role: "user", content: "hi" }] })
  })
  server.stop(true)
  return { res, text: await res.text() }
}

describe("quota: the lane honours it", () => {
  test("a 200 whose only content is a notice becomes a 429", async () => {
    const { res, text } = await lane({
      events: [
        'data: {"type":"text","text":"You have reached your daily message limit. It resets in 3 hours."}',
        'data: {"type":"done"}'
      ]
    })
    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).toBe("10800")
    const body = JSON.parse(text)
    expect(body.error.code).toBe("quota_exhausted")
    expect(body.error.reset_at).toBeTruthy()
  })

  test("the refusal is never delivered as assistant content", async () => {
    const { text } = await lane({
      events: [
        'data: {"type":"text","text":"You have reached your daily message limit."}',
        'data: {"type":"done"}'
      ]
    })
    // The notice may appear in the error body (that is where an explanation
    // belongs) but never as a content delta.
    expect(text).not.toContain("chat.completion.chunk")
    expect(text).not.toContain('"content":"You have reached')
    expect(JSON.parse(text).error.code).toBe("quota_exhausted")
  })

  test("a real answer still streams, and streams early", async () => {
    const long = "Here is the answer you asked for, with enough detail to pass the hold-back window. ".repeat(3)
    const { res, text } = await lane({
      events: ['data: ' + JSON.stringify(long), 'data: {"type":"done"}']
    })
    expect(res.status).toBe(200)
    expect(text).toContain("chat.completion.chunk")
    expect(text).toContain("Here is the answer")
    expect(text).toContain("[DONE]")
  })

  test("a short real answer is not swallowed by the hold-back", async () => {
    const { res, text } = await lane({ events: ['data: "ok"', 'data: {"type":"done"}'] })
    expect(res.status).toBe(200)
    expect(text).toContain('"content":"ok"')
  })

  test("a chunk shape the site did not use before still reaches the client", async () => {
    // The regression this guards: reading only a bare JSON string meant a
    // shape change produced empty replies with no error at all.
    const { res, text } = await lane({
      events: [
        'data: {"type":"chunk","text":"Hello "}',
        'data: {"type":"chunk","text":"from a new shape"}',
        'data: {"type":"done"}'
      ]
    })
    expect(res.status).toBe(200)
    expect(text).toContain("Hello from a new shape")
  })
})
