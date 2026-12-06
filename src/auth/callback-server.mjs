// @ts-check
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
//
// The server itself lives in capture-server.mjs now: the /callback route,
// the Host rule, the single-use attempt and the timeout are shared with the
// /capture route, so the two listeners cannot drift apart. This module is
// the OAuth-shaped face of that server.

import { startCaptureServer } from "./capture-server.mjs"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])

/**
 * @param {string | undefined} host
 * @returns {boolean}
 */
function isLoopbackHost(host) {
  if (!host) return false
  const bare = String(host).replace(/:\d+$/, "").toLowerCase()
  return LOOPBACK_HOSTS.has(bare)
}

// Shared with capture-server.mjs, which enforces the same Host rule on
// its /capture and /helper routes.
export { isLoopbackHost }

/**
 * listen({ onCallback, timeoutMs, port }) -> { url, port, close, result }
 *
 * onCallback receives { code, state, url } and returns a string describing
 * the outcome for the browser. It should validate state itself and throw on
 * a mismatch; the thrown message is shown to the user, never to the log.
 * The result shape is unchanged from before the delegation.
 *
 * @param {{ onCallback?: function(Object): Promise<string>, timeoutMs?: number, port?: number }} [options]
 * @returns {Promise<{ url: string, port: number, result: Promise<Object>, close: function(): void }>}
 */
export async function listen({ onCallback, timeoutMs = 180_000, port = 0 } = {}) {
  const server = await startCaptureServer({
    onCallback,
    timeoutMs,
    port,
    // The OAuth listener serves no capture route and no helper page: a
    // /capture POST here is a 404, exactly as before.
    state: ""
  })
  // The shared server adds a `kind` field; the old shape had none.
  const result = server.result.then((value) => {
    if (value && typeof value === "object" && "kind" in value) {
      const { kind: _kind, ...rest } = value
      return rest
    }
    return value
  })
  return { url: server.url, port: server.port, result, close: server.close }
}
