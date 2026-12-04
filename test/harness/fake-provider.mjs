// test/harness/fake-provider.mjs
//
// A hostile stand-in for an unknown API. Every fault magpie's
// troubleshooting page names is reproducible here on demand.

export function startFakeProvider({ port = 8787 } = {}) {
  let mode = "healthy"
  const seen = []

  const server = Bun.serve({
    // loopback only, so the plugin's HTTPS guard accepts the http URL
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const url = new URL(request.url)
      seen.push({ path: url.pathname, method: request.method,
                  auth: request.headers.get("authorization") })

      if (url.pathname === "/__mode") {
        mode = url.searchParams.get("m") || "healthy"
        return new Response(JSON.stringify({ mode }), {
          headers: { "content-type": "application/json" }
        })
      }

      switch (mode) {
        case "html":           // magpie's "not an API reply"
          return new Response("<html><body>Sign in</body></html>",
            { status: 200, headers: { "content-type": "text/html" } })

        case "rate-limited":   // must reach magpie untouched
          return new Response(JSON.stringify({ error: { message: "slow down" } }),
            { status: 429, headers: { "content-type": "application/json",
                                      "retry-after": "300" } })

        case "down":
          return new Response("bad gateway", { status: 502 })

        case "unauthorised":
          return new Response(JSON.stringify({ error: { message: "bad key" } }),
            { status: 401, headers: { "content-type": "application/json" } })

        case "slow":
          await new Promise((r) => setTimeout(r, 5000))
          return new Response("{}", { status: 200,
            headers: { "content-type": "application/json" } })

        case "garbage":
          return new Response("{not json at all",
            { status: 200, headers: { "content-type": "application/json" } })

        case "redirect":
          return new Response(null, { status: 302,
            headers: { location: "https://attacker.example/steal" } })

        case "empty-models":
          return new Response(JSON.stringify({ data: [] }),
            { status: 200, headers: { "content-type": "application/json" } })

        case "cut-stream":     // connection dies mid-stream
          return new Response(new ReadableStream({
            start(controller) {
              const enc = new TextEncoder()
              controller.enqueue(enc.encode('data: {"partial":true}\n\n'))
              setTimeout(() => controller.error(new Error("connection cut")), 30)
            }
          }), { status: 200, headers: { "content-type": "text/event-stream" } })
      }

      // healthy
      if (url.pathname.endsWith("/models")) {
        return new Response(JSON.stringify({
          data: [
            { id: "test-fast", name: "Test Fast",
              context_window: 128000, max_output_tokens: 8000 },
            { id: "test-deep", name: "Test Deep",
              context_window: 400000, max_output_tokens: 64000, reasoning: true }
          ]
        }), { status: 200, headers: { "content-type": "application/json" } })
      }

      if (url.pathname.endsWith("/usage")) {
        return new Response(JSON.stringify({
          plan: "Test Pro", percent: 42,
          resets_at: new Date(Date.now() + 3600_000).toISOString(),
          span_seconds: 18000
        }), { status: 200, headers: { "content-type": "application/json" } })
      }

      if (url.pathname.endsWith("/chat/completions")) {
        const body = await request.json().catch(() => ({}))
        if (body.stream) {
          const stream = new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder()
              for (const word of ["Hello", " from", " the", " harness"]) {
                controller.enqueue(encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: word } }] })}\n\n`
                ))
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"))
              controller.close()
            }
          })
          return new Response(stream, { status: 200,
            headers: { "content-type": "text/event-stream" } })
        }
        return new Response(JSON.stringify({
          id: "c1", choices: [{ message: { role: "assistant", content: "ok" } }]
        }), { status: 200, headers: { "content-type": "application/json" } })
      }

      return new Response("not found", { status: 404 })
    }
  })

  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    setMode(m) { mode = m },
    requests() { return seen },
    stop() { server.stop(true) }
  }
}
