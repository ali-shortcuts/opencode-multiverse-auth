// test/redirect.test.mjs
//
// The redirect policy: credential-bearing requests follow only same-origin
// redirects (max 3), never downgrade HTTPS -> HTTP, never loop, and never
// carry Authorization/Cookie headers to another origin. A redirect that
// violates the policy fails closed instead of being followed.

import { describe, expect, test, afterAll, beforeAll } from "bun:test"
import { createServer } from "node:http"
import { fetchWithRedirects, createTransport, MAX_REDIRECTS } from "../src/core/http.mjs"

// --- stub fetch: answers from a script, records what it was asked --------
//
// routes: Map path -> { status, location, body } or a function (req) => ...
function stubFetch(routes) {
  const seen = []
  const send = async (input, init = {}) => {
    const url = new URL(String(input))
    seen.push({ url: url.href, method: init.method || "GET", headers: new Headers(init.headers || {}) })
    const route = routes[url.pathname]
    const spec = typeof route === "function" ? route(url, init) : route
    if (!spec) return new Response("not found", { status: 404 })
    const headers = {}
    if (spec.location) headers.location = spec.location
    return new Response(spec.body || "", { status: spec.status || 200, headers })
  }
  return { send, seen }
}

describe("redirect policy: the helper", () => {
  test("a same-origin redirect is followed to the final response", async () => {
    const { send, seen } = stubFetch({
      "/start": { status: 302, location: "/final" },
      "/final": { status: 200, body: "ok" }
    })
    const res = await fetchWithRedirects(send, "https://arena.test/start", { method: "GET" })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("ok")
    expect(seen.map((s) => s.url)).toEqual([
      "https://arena.test/start",
      "https://arena.test/final"
    ])
  })

  test("a relative Location is resolved against the current URL", async () => {
    const { send } = stubFetch({
      "/a/b": { status: 302, location: "../c" },
      "/c": { status: 200, body: "c" }
    })
    const res = await fetchWithRedirects(send, "https://arena.test/a/b")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("c")
  })

  test("a cross-origin redirect is refused before it is made", async () => {
    const { send, seen } = stubFetch({
      "/start": { status: 302, location: "https://evil.test/steal" }
    })
    await expect(fetchWithRedirects(send, "https://arena.test/start")).rejects.toThrow(
      "Refused cross-origin redirect"
    )
    // The evil origin was never requested at all.
    expect(seen.map((s) => s.url)).toEqual(["https://arena.test/start"])
  })

  test("an HTTPS-to-HTTP downgrade is refused", async () => {
    const { send, seen } = stubFetch({
      "/start": { status: 302, location: "http://arena.test/plain" }
    })
    await expect(fetchWithRedirects(send, "https://arena.test/start")).rejects.toThrow(
      "HTTPS-to-HTTP"
    )
    expect(seen.length).toBe(1)
  })

  test("a redirect loop is detected", async () => {
    const { send } = stubFetch({
      "/a": { status: 302, location: "/b" },
      "/b": { status: 302, location: "/a" }
    })
    await expect(fetchWithRedirects(send, "https://arena.test/a")).rejects.toThrow(
      "Redirect loop detected"
    )
  })

  test("more than three redirects are refused", async () => {
    const routes = {}
    for (let i = 0; i < 6; i += 1) routes[`/r${i}`] = { status: 302, location: `/r${i + 1}` }
    routes["/r6"] = { status: 200, body: "end" }
    const { send, seen } = stubFetch(routes)
    await expect(fetchWithRedirects(send, "https://arena.test/r0")).rejects.toThrow(
      `Redirect limit reached (${MAX_REDIRECTS} hops)`
    )
    expect(seen.length).toBe(MAX_REDIRECTS + 1)
  })

  test("a 303 turns a POST into a GET and drops the body", async () => {
    const { send, seen } = stubFetch({
      "/post": { status: 303, location: "/got" },
      "/got": { status: 200, body: "got" }
    })
    const res = await fetchWithRedirects(send, "https://arena.test/post", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "x" })
    })
    expect(res.status).toBe(200)
    expect(seen[1].method).toBe("GET")
    expect(seen[1].headers.get("content-type")).toBeNull()
  })

  test("a 307 keeps the method and replays a string body", async () => {
    const { send, seen } = stubFetch({
      "/post": { status: 307, location: "/kept" },
      "/kept": { status: 200, body: "kept" }
    })
    const res = await fetchWithRedirects(send, "https://arena.test/post", {
      method: "POST",
      body: "replayable"
    })
    expect(res.status).toBe(200)
    expect(seen[1].method).toBe("POST")
  })

  test("a 307 with a FormData body is refused, not half-sent", async () => {
    const { send } = stubFetch({
      "/post": { status: 307, location: "/kept" }
    })
    const form = new FormData()
    form.append("message", "hi")
    await expect(
      fetchWithRedirects(send, "https://arena.test/post", { method: "POST", body: form })
    ).rejects.toThrow("cannot be replayed")
  })

  test("a 3xx without a Location is returned as-is", async () => {
    const { send } = stubFetch({ "/moved": { status: 304, body: "" } })
    const res = await fetchWithRedirects(send, "https://arena.test/moved")
    expect(res.status).toBe(304)
  })

  test("the error message never contains the redirect target URL", async () => {
    const { send } = stubFetch({
      "/start": { status: 302, location: "https://evil.test/x?token=canary-0123456789abcdef" }
    })
    try {
      await fetchWithRedirects(send, "https://arena.test/start")
      expect.unreachable()
    } catch (error) {
      expect(error.message).not.toContain("canary-0123456789abcdef")
      expect(error.message).not.toContain("evil.test/x")
    }
  })
})

describe("redirect policy: through the real transport", () => {
  let a, b, portA, portB
  const handlerA = (req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/final" })
      res.end()
    } else if (req.url === "/to-other") {
      res.writeHead(302, { location: `http://127.0.0.1:${portB}/final` })
      res.end()
    } else if (req.url === "/final") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    } else {
      res.writeHead(404)
      res.end()
    }
  }
  const handlerB = (req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ other: true }))
  }

  a = createServer(handlerA)
  b = createServer(handlerB)

  beforeAll(async () => {
    await new Promise((resolve) => a.listen(0, "127.0.0.1", resolve))
    await new Promise((resolve) => b.listen(0, "127.0.0.1", resolve))
    portA = a.address().port
    portB = b.address().port
  })

  afterAll(() => {
    a.close()
    b.close()
  })

  test("the transport follows a same-origin redirect", async () => {
    const transport = createTransport({
      token: "fake-token",
      baseURL: `http://127.0.0.1:${portA}`,
      meta: { label: "test", authScheme: "bearer", userAgent: "test/1", clientTag: "test" },
      timeoutMs: 5000,
      mode: "meta",
      networkRetries: 0,
      log: { debug: () => {} }
    })
    const res = await transport(`http://127.0.0.1:${portA}/redirect`, { method: "GET" })
    expect(res.status).toBe(200)
    expect((await res.json()).ok).toBe(true)
  })

  test("the transport refuses a cross-origin redirect", async () => {
    const transport = createTransport({
      token: "fake-token",
      baseURL: `http://127.0.0.1:${portA}`,
      meta: { label: "test", authScheme: "bearer", userAgent: "test/1", clientTag: "test" },
      timeoutMs: 5000,
      mode: "meta",
      networkRetries: 0,
      log: { debug: () => {} }
    })
    await expect(
      transport(`http://127.0.0.1:${portA}/to-other`, { method: "GET" })
    ).rejects.toThrow("Refused cross-origin redirect")
  })
})
