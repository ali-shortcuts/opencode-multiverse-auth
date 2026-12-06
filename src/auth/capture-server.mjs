// @ts-check
// src/auth/capture-server.mjs
//
// The shared loopback server for a browser sign-in.
//
// One server, two routes, one attempt:
//
//   GET  /callback?code=…&state=…   OAuth authorization-code callback
//   POST /capture                    a credential delivered by a page the
//                                    user is already signed in on
//   GET  /helper                     a minimal page that tries the
//                                    provider's token-mint endpoint and
//                                    posts the result to /capture
//
// Everything else is refused. The security posture is the same as the
// callback listener this grew out of (see callback-server.mjs):
//
//   - bind to 127.0.0.1 only, never 0.0.0.0
//   - a Host header that is not loopback is refused (DNS rebinding)
//   - one attempt, one use: the first completed capture or callback
//     settles the attempt; a second request gets 409
//   - every capture carries a single-use random state token, checked with
//     a constant-time comparison before the payload is accepted
//   - the request body is size-limited, and the server always closes —
//     on success, on timeout, on cancel, in a finally block
//   - nothing is logged that contains the credential, the code or the
//     state; the helper page never echoes the credential back
//
// The server never reads a browser cookie store and never drives a
// browser. It only receives what a page the user is already signed in on
// chooses to post to it.

import { createServer } from "node:http"
import { verifyState } from "./pkce.mjs"
import { isLoopbackHost } from "./callback-server.mjs"

const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_MAX_BODY_BYTES = 65_536

/**
 * @param {string} title
 * @param {string} detail
 * @returns {string}
 */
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
  code{color:#e6e8ee}
</style>
<div class="card"><h1>${title}</h1><p>${detail}</p></div>`

/**
 * The minimal helper page served from loopback. It runs on 127.0.0.1, so a
 * cross-origin mint fetch needs the provider to allow this origin with
 * credentials — most providers do not, which is why the page falls back to
 * the bookmarklet instructions instead of pretending the fetch worked.
 * The page never displays the token it fetched.
 *
 * @param {{ state: string, mintUrl: string, mintMethod: string, tokenPath: string, captureUrl: string, providerLabel: string, bookmarklet?: string }} options
 * @returns {string}
 */
export function buildHelperPage({ state, mintUrl, mintMethod, tokenPath, captureUrl, providerLabel, bookmarklet }) {
  /**
   * @param {unknown} value
   * @returns {string}
   */
  // JSON.stringify emits a safely-escaped double-quoted JS string literal
  // (quotes, backslashes and control characters, including newlines); the
  // extra < replacement keeps a literal "</script>" from closing the script
  // block in the HTML parser. This is the form CodeQL recognises as a
  // sanitizer for code construction (the previous hand-rolled escaper was
  // flagged as "improper code sanitization" and missed newlines).
  const json = (value) => JSON.stringify(String(value ?? "")).replace(/</g, "\\u003c")
  const bookmarkletLink = bookmarklet
    ? `<p>Drag this link to your bookmarks bar, then click it on the ${providerLabel} tab after you have signed in:<br><a href="${bookmarklet.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}">Capture ${providerLabel} token</a></p>`
    : ""
  return `<!doctype html>
<meta charset="utf-8">
<title>Sign in — ${providerLabel}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#0f1115;color:#e6e8ee}.card{max-width:36rem;padding:2.5rem;border-radius:14px;background:#171a21}h1{font-size:1.15rem;margin:0 0 .75rem}p{margin:0 0 .75rem;color:#9aa3b2;font-size:.95rem}code{color:#e6e8ee}</style>
<div class="card"><h1>Signing in to ${providerLabel}</h1><p id="status">Trying to read the session from your logged-in tab…</p><p id="hint" hidden>Automatic capture did not work from this page. Use the bookmarklet on the ${providerLabel} tab instead, or paste the credential manually — the plugin never reads your browser's cookie store.</p>${bookmarkletLink}</div>
<script>
(function () {
  var status = document.getElementById("status")
  var hint = document.getElementById("hint")
  var mintUrl = ${json(mintUrl)}
  var tokenPath = ${json(tokenPath)}
  var captureUrl = ${json(captureUrl)}
  var state = ${json(state)}
  function fail(message) {
    status.textContent = message
    hint.hidden = false
  }
  function tokenFrom(payload) {
    var at = payload
    for (var part of tokenPath.split(".")) {
      if (!at || typeof at !== "object") return ""
      at = at[part]
    }
    return typeof at === "string" ? at : ""
  }
  if (!mintUrl) { fail("This provider has no browser-readable sign-in endpoint. Use manual paste instead."); return }
  fetch(mintUrl, { method: ${json(mintMethod || "POST")}, credentials: "include", headers: { accept: "application/json" } })
    .then(function (r) { if (!r.ok) throw new Error("mint " + r.status); return r.json() })
    .then(function (payload) {
      var value = tokenFrom(payload)
      if (!value) throw new Error("no token in mint response")
      return fetch(captureUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: state, kind: "access", value: value }) })
    })
    .then(function (r) {
      if (!r.ok) throw new Error("capture " + r.status)
      status.textContent = "Signed in — you can close this tab and return to magpie."
    })
    .catch(function () { fail("Automatic capture did not work from this page. Use the bookmarklet on the provider tab instead, or paste the credential manually.") })
})()
</script>`
}

/**
 * buildBookmarklet({ captureUrl, state, mintUrl, mintMethod, tokenPath }) -> string
 *
 * A javascript: URL the user drags to their bookmarks bar and clicks on the
 * provider's own tab after logging in. It runs on the provider's origin, so
 * it can call the provider's token-mint endpoint the way the site's own web
 * client does (credentials included), then posts the minted token to the
 * loopback capture server. It reads no cookie and no storage — the cookie
 * is httpOnly and unreadable by design — and it posts only to 127.0.0.1.
 * The token is never displayed.
 *
 * @param {{ captureUrl: string, state: string, mintUrl: string, mintMethod?: string, tokenPath?: string }} options
 * @returns {string}
 */
export function buildBookmarklet({ captureUrl, state, mintUrl, mintMethod = "POST", tokenPath = "data.accessToken" }) {
  const code = `(function(){var s=${JSON.stringify(state)},c=${JSON.stringify(captureUrl)},m=${JSON.stringify(mintUrl)},p=${JSON.stringify(tokenPath)};function tok(o){var a=o;for(var k of p.split(".")){if(!a||typeof a!=="object")return"";a=a[k]}return typeof a==="string"?a:""}fetch(m,{method:${JSON.stringify(mintMethod)},credentials:"include",headers:{accept:"application/json"}}).then(function(r){if(!r.ok)throw new Error("mint "+r.status);return r.json()}).then(function(j){var v=tok(j);if(!v)throw new Error("no token");return fetch(c,{method:"POST",mode:"no-cors",headers:{"content-type":"text/plain"},body:JSON.stringify({state:s,kind:"access",value:v})})}).then(function(){alert("Signed in — return to magpie.")}).catch(function(e){alert("Could not capture the session ("+e.message+"). Use manual paste instead.")})})()`
  return `javascript:${encodeURIComponent(code)}`
}

/**
 * startCaptureServer({ onCapture, onCallback, helper, state, timeoutMs, port, maxBodyBytes, log })
 *   -> { url, captureUrl, helperUrl, port, result, close }
 *
 * onCapture receives the parsed JSON payload of a POST /capture and returns
 * a short outcome string for the browser; it must validate the credential
 * shape itself. onCallback receives { code, state, url } for a GET
 * /callback, as in callback-server.mjs. Either handler may be omitted when
 * the attempt does not use that route.
 *
 * The result promise resolves once, to { ok, kind, ... } or
 * { ok: false, reason } ("timeout" | "closed" | "rejected" | "access_denied").
 *
 * @param {{ onCapture?: function(Object): Promise<string>, onCallback?: function(Object): Promise<string>, helper?: { mintUrl?: string, mintPath?: string, mintMethod?: string, tokenPath?: string, providerLabel?: string }, state?: string, timeoutMs?: number, port?: number, maxBodyBytes?: number, log?: { debug?: function(...unknown): void } }} [options]
 * @returns {Promise<import("../core/types.mjs").CaptureServerHandle>}
 */
export async function startCaptureServer({
  onCapture,
  onCallback,
  helper,
  state = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  port = 0,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  log
} = {}) {
  /** @type {function(Object): void} */
  let settle
  const result = new Promise((resolve) => {
    settle = resolve
  })

  let done = false
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null

  // The port the server actually bound to, for the URLs the helper page
  // and the bookmarklet use. Before listen() it is the requested port.
  const portOf = () => {
    const address = server.address()
    return address && typeof address === "object" ? address.port : port
  }

  const server = createServer((req, res) => {
    /**
     * @param {number} status
     * @param {Object} obj
     */
    const sendJson = (status, obj) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store"
      })
      res.end(JSON.stringify(obj))
    }
    /**
     * @param {number} status
     * @param {string} html
     */
    const sendPage = (status, html) => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer"
      })
      res.end(html)
    }

    // DNS rebinding: a Host that is not loopback must not be served.
    if (!isLoopbackHost(req.headers.host)) {
      if (req.method === "POST") sendJson(421, { ok: false, error: "wrong_host" })
      else sendPage(421, PAGE("Wrong host", "This listener only answers for 127.0.0.1."))
      return
    }

    if (done) {
      if (req.method === "POST") sendJson(409, { ok: false, error: "already_used" })
      else sendPage(409, PAGE("Already used", "This sign-in attempt has already finished."))
      return
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`)

    if (req.method === "GET" && url.pathname === "/callback") {
      if (!onCallback) {
        sendPage(404, PAGE("Not found", "This listener does not serve callbacks."))
        return
      }
      const code = url.searchParams.get("code")
      const gotState = url.searchParams.get("state")
      const denied = url.searchParams.get("error")
      if (denied) {
        done = true
        sendPage(200, PAGE("Sign-in cancelled", "You can close this tab."))
        finish({ ok: false, reason: "access_denied", error: denied })
        return
      }
      if (!code || !gotState) {
        sendPage(400, PAGE("Not a callback", "This request carried no authorization code."))
        return
      }
      done = true
      Promise.resolve()
        .then(() => onCallback({ code, state: gotState, url }))
        .then((detail) => {
          sendPage(200, PAGE("Signed in", detail || "You can close this tab and return to magpie."))
          finish({ ok: true, kind: "callback", code, state: gotState })
        })
        .catch((error) => {
          sendPage(400, PAGE("Sign-in failed", String(error?.message || "The callback was rejected.")))
          finish({ ok: false, reason: error?.code || "rejected", message: error?.message })
        })
      return
    }

    if (req.method === "GET" && url.pathname === "/helper") {
      if (!helper) {
        sendPage(404, PAGE("Not found", "This listener does not serve a helper page."))
        return
      }
      sendPage(
        200,
        buildHelperPage({
          state,
          mintUrl: helper.mintUrl || "",
          mintMethod: helper.mintMethod || "POST",
          tokenPath: helper.tokenPath || "data.accessToken",
          captureUrl: `http://127.0.0.1:${portOf()}/capture`,
          providerLabel: helper.providerLabel || "the provider",
          // The bookmarklet runs on the provider's own page, so it uses
          // the relative mint path (same origin) when one is declared.
          bookmarklet: helper.mintPath || helper.mintUrl
            ? buildBookmarklet({
                captureUrl: `http://127.0.0.1:${portOf()}/capture`,
                state,
                mintUrl: helper.mintPath || helper.mintUrl || "",
                mintMethod: helper.mintMethod || "POST",
                tokenPath: helper.tokenPath || "data.accessToken"
              })
            : ""
        })
      )
      return
    }

    if (req.method === "POST" && url.pathname === "/capture") {
      if (!onCapture) {
        sendJson(404, { ok: false, error: "not_found" })
        return
      }
      let size = 0
      /** @type {Buffer[]} */
      const chunks = []
      let tooBig = false
      req.on("data", (chunk) => {
        size += chunk.length
        if (size > maxBodyBytes) {
          tooBig = true
          return
        }
        chunks.push(chunk)
      })
      req.on("end", () => {
        if (tooBig) {
          sendJson(413, { ok: false, error: "too_large" })
          return
        }
        let payload
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        } catch {
          sendJson(400, { ok: false, error: "bad_json" })
          return
        }
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          sendJson(400, { ok: false, error: "bad_payload" })
          return
        }
        // The state is checked before anything in the payload is trusted.
        // A mismatch does not consume the attempt: a stray page must not
        // be able to burn the one capture a real sign-in needs.
        if (!verifyState(state, payload.state)) {
          sendJson(400, { ok: false, error: "state_mismatch" })
          return
        }
        const value = typeof payload.value === "string" ? payload.value : ""
        if (!value) {
          sendJson(400, { ok: false, error: "no_credential" })
          return
        }
        done = true
        Promise.resolve()
          .then(() => onCapture(payload))
          .then((detail) => {
            sendJson(200, { ok: true })
            finish({ ok: true, kind: "capture", detail: detail || "captured" })
          })
          .catch((error) => {
            sendJson(400, { ok: false, error: error?.code || "rejected" })
            finish({ ok: false, reason: error?.code || "rejected", message: error?.message })
          })
      })
      return
    }

    if (req.method === "POST") sendJson(404, { ok: false, error: "not_found" })
    else sendPage(404, PAGE("Not found", "Only /callback, /capture and /helper are served."))
  })

  /**
   * @param {Object} value
   */
  const finish = (value) => {
    if (timer) clearTimeout(timer)
    setTimeout(() => {
      try {
        server.close()
      } catch {}
    }, 25).unref?.()
    settle(value)
  }

  await /** @type {Promise<void>} */ (
    new Promise((resolve, reject) => {
      server.once("error", reject)
      // 127.0.0.1 only: binding 0.0.0.0 would expose the capture on the LAN.
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
  )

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

  log?.debug?.(`capture server listening on 127.0.0.1:${boundPort}`)

  return {
    url: `http://127.0.0.1:${boundPort}/callback`,
    captureUrl: `http://127.0.0.1:${boundPort}/capture`,
    helperUrl: `http://127.0.0.1:${boundPort}/helper`,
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
