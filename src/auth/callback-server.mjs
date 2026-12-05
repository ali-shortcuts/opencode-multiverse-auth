// src/auth/callback-server.mjs
//
// A loopback-only callback listener for a browser sign-in.
//
// The hard part of a local OAuth callback is not receiving the code, it is
// refusing everything else. On a shared machine another local process can
// connect to any loopback port; a page in any browser tab can navigate to
// http://127.0.0.1:PORT/ with whatever query string it likes. So:
//
//   - bind to 127.0.0.1 only, never 0.0.0.0
//   - one attempt, one route, one use: the server closes after the first
//     completed callback, so a second request cannot replay anything
//   - the state parameter is checked before the code is accepted, by the
//     caller's own verifier (see pkce.mjs), and a mismatch is not treated as
//     success
//   - a request with a Host header that is not loopback is refused, which
//     blocks DNS-rebinding attacks that point a name at 127.0.0.1
//   - nothing is logged that contains the code or the state
//   - a timeout closes the port so a forgotten attempt does not linger

import { createServer } from "node:http"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])

function isLoopbackHost(host) {
  if (!host) return false
  const bare = String(host).replace(/:\d+$/, "").toLowerCase()
  return LOOPBACK_HOSTS.has(bare)
}

const PAGE = (title, detail) => `<!doctype html>
<meta charset="utf-8">
<title>${title}</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;
       min-height:100vh;background:#0f1115;color:#e6e8ee}
  .card{max-width:34rem;padding:2.5rem;border-radius:14px;background:#171a21;
        box-shadow:0 12px 40px rgba(0,0,0,.45)}
  h1{font-size:1.15rem;margin:0 0 .75rem}
  p{margin:0;color:#9aa3b2;font-size:.95rem}
</style>
<div class="card"><h1>${title}</h1><p>${detail}</p></div>`

/**
 * listen({ onCallback, timeoutMs, port }) -> { url, port, close, result }
 *
 * onCallback receives { code, state, url } and returns a string describing the
 * outcome for the browser. It should validate state itself and throw on a
 * mismatch; the thrown message is shown to the user, never to the log.
 */
export async function listen({ onCallback, timeoutMs = 180_000, port = 0 } = {}) {
  let settle
  const result = new Promise((resolve) => {
    settle = resolve
  })

  let done = false
  let timer = null

  const server = createServer((req, res) => {
    const send = (status, html) => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // A callback page never needs to run anything or be framed.
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer"
      })
      res.end(html)
    }

    // DNS rebinding: a Host that is not loopback must not be served, or a
    // remote name resolved to 127.0.0.1 would become a local origin.
    if (!isLoopbackHost(req.headers.host)) {
      send(421, PAGE("Wrong host", "This listener only answers for 127.0.0.1."))
      return
    }

    if (done) {
      send(409, PAGE("Already used", "This sign-in attempt has already finished."))
      return
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`)
    if (url.pathname !== "/callback") {
      send(404, PAGE("Not found", "Only /callback is served."))
      return
    }

    const code = url.searchParams.get("code")
    const state = url.searchParams.get("state")
    const denied = url.searchParams.get("error")

    if (denied) {
      // The user pressed "cancel" at the service. Not an attack, still over.
      done = true
      send(200, PAGE("Sign-in cancelled", "You can close this tab."))
      finish({ ok: false, reason: "access_denied", error: denied })
      return
    }

    if (!code || !state) {
      // A random tab hitting the port must not consume the attempt.
      send(400, PAGE("Not a callback", "This request carried no authorization code."))
      return
    }

    done = true
    Promise.resolve()
      .then(() => onCallback({ code, state, url }))
      .then((detail) => {
        send(200, PAGE("Signed in", detail || "You can close this tab and return to magpie."))
        finish({ ok: true, code, state })
      })
      .catch((error) => {
        // A state mismatch is exactly what this branch is for.
        send(400, PAGE("Sign-in failed", String(error?.message || "The callback was rejected.")))
        finish({ ok: false, reason: error?.code || "rejected", message: error?.message })
      })
  })

  const finish = (value) => {
    if (timer) clearTimeout(timer)
    // Give the response a tick to flush before dropping the socket.
    setTimeout(() => {
      try {
        server.close()
      } catch {}
    }, 25).unref?.()
    settle(value)
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    // 127.0.0.1 only: binding 0.0.0.0 would expose the callback on the LAN.
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const actual = server.address()
  const boundPort = typeof actual === "object" && actual ? actual.port : port

  timer = setTimeout(() => {
    if (done) return
    done = true
    finish({ ok: false, reason: "timeout" })
    try {
      server.close()
    } catch {}
  }, timeoutMs)
  timer.unref?.()

  return {
    url: `http://127.0.0.1:${boundPort}/callback`,
    port: boundPort,
    result,
    close() {
      if (!done) {
        done = true
        finish({ ok: false, reason: "closed" })
      }
      try {
        server.close()
      } catch {}
    }
  }
}
