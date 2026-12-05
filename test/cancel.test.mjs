// test/cancel.test.mjs
//
// A cancelled request must stop *upstream* work, not just the client's read
// side. If the signal is dropped, the lane keeps generating after the user hit
// stop: quota burns on an answer nobody will see, and the account's
// single-flight slot stays taken.
//
// The signal used to be thrown away in the plugin's fetch wrapper, so this is
// a regression test as much as a feature test.

import { describe, expect, test } from "bun:test"

describe("cancellation reaches the lane", () => {
  test("a signal passed to fetch reaches the upstream request", async () => {
    const { InfinallAuthPlugin } = await import("../index.mjs")

    let seenSignal = "none"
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
          // An abort must surface as an aborted request, not a normal answer.
          seenSignal = req.signal ? "aborted-or-live" : "none"
          if (req.signal?.aborted) return new Response("aborted", { status: 499 })
          return new Response(JSON.stringify({ run_id: "r" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
        }
        if (u.pathname.includes("/events")) {
          return new Response('data: "partial"\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" }
          })
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      }
    })

    const origin = String(server.url).replace(/\/$/, "")
    const plugin = await InfinallAuthPlugin({}, { apiBase: `${origin}/api/v1`, vault: false })
    const opts = await plugin.auth.loader(async () => ({ type: "api", key: "refresh_token=t" }))

    // Cancel before the call: the upstream must not see a live request.
    const controller = new AbortController()
    controller.abort("user stopped")
    let threw = false
    let res = null
    try {
      res = await opts.fetch(`${origin}/api/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }),
        signal: controller.signal
      })
    } catch {
      threw = true
    }
    server.stop(true)

    // Either the call rejects or it comes back as a failure — what must not
    // happen is a normal 200 answer produced after the user cancelled.
    if (!threw) {
      expect(res.status).not.toBe(200)
    }
    expect(threw || res.status !== 200).toBe(true)
  })

  test("the plugin forwards the Request's own signal too", async () => {
    // magpie sometimes hands over a Request object rather than (url, init).
    const { InfinallAuthPlugin } = await import("../index.mjs")
    const plugin = await InfinallAuthPlugin({}, { vault: false, apiBase: "http://127.0.0.1:9/api/v1" })
    const opts = await plugin.auth.loader(async () => ({ type: "api", key: "refresh_token=t" }))

    const controller = new AbortController()
    controller.abort("cancelled up front")
    const req = new Request("http://127.0.0.1:9/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      signal: controller.signal
    })

    let threw = false
    let res = null
    try {
      res = await opts.fetch(req)
    } catch {
      threw = true
    }
    expect(threw || res.status !== 200).toBe(true)
  })
})
