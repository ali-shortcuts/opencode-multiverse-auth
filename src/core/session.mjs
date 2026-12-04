// src/core/session.mjs — credential normalisers and session codecs for the
// two web-chat lanes. Everything here is pure string/JSON work: no fetch, no
// state, so tests can cover the paste formats users actually send.
//
//  Infinall: the web app (app.infinall.ai) leaves a `refresh_token` cookie.
//  The plugin exchanges it at POST /auth/refresh for a short-lived Bearer
//  access token; the endpoint rotates the cookie, so the rotated value is
//  kept and pushed back through the auth.refresh hook.
//
//  Arena: the web app (arena.ai) leaves `arena-auth-prod-v1`, a
//  `base64-`-prefixed URL-safe base64 JSON session
//  {access_token, refresh_token, expires_at}. Signed-in Supabase sessions
//  exceed 3180 bytes and the app splits the cookie into numbered chunks
//  (`arena-auth-prod-v1.0`, `.1`, …) that must be joined in order.

const COOKIE_CHUNK_SIZE = 3180
const ARENA_COOKIE_NAME = "arena-auth-prod-v1"

function base64UrlDecode(input) {
  let text = String(input || "").replace(/-/g, "+").replace(/_/g, "/")
  const pad = text.length % 4
  if (pad === 1) return null
  if (pad) text += "=".repeat(4 - pad)
  try {
    const binary = atob(text)
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function parseJsonSafe(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// --- JWT helpers (signature is never verified; expiry only) -------------

export function jwtPayload(token) {
  const parts = String(token || "").split(".")
  if (parts.length < 2) return null
  const decoded = base64UrlDecode(parts[1])
  if (decoded == null) return null
  const payload = parseJsonSafe(decoded)
  return payload && typeof payload === "object" ? payload : null
}

export function jwtExp(token) {
  const exp = Number(jwtPayload(token)?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp : 0
}

// --- Infinall credential -------------------------------------------------

// Accepts, in order:
//   1. a credential.json payload, including {"cookies":{"refresh_token":…}}
//      and cookie-export arrays [{"name":"refresh_token","value":…}, …]
//   2. a raw Cookie header or a `refresh_token=…` pair
//   3. a bare token (no `=` and no `;`)
export function normaliseInfinallRefresh(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return ""

  if (text.startsWith("{") || text.startsWith("[")) {
    const parsed = parseJsonSafe(text)
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (entry?.name === "refresh_token" && entry?.value) {
          return String(entry.value).trim()
        }
      }
      return ""
    }
    if (parsed && typeof parsed === "object") {
      const cookies = parsed.cookies
      if (Array.isArray(cookies)) {
        for (const entry of cookies) {
          if (entry?.name === "refresh_token" && entry?.value) {
            return String(entry.value).trim()
          }
        }
      } else if (cookies && typeof cookies === "object") {
        const value = cookies.refresh_token || cookies.refreshToken
        if (value) return String(value).trim()
      }
      for (const key of ["refresh_token", "refreshToken", "key", "apiKey", "api_key"]) {
        if (parsed[key]) return String(parsed[key]).trim()
      }
      return ""
    }
    return ""
  }

  for (const part of text.split(";")) {
    const piece = part.trim()
    for (const name of ["refresh_token=", "refreshToken="]) {
      if (piece.startsWith(name)) return piece.slice(name.length).trim()
    }
  }
  if (!text.includes("=") && !text.includes(";")) return text
  return ""
}

// --- Arena session cookie ------------------------------------------------

export function decodeArenaSession(value) {
  const token = String(value ?? "").trim()
  if (!token.startsWith("base64-")) return null
  const decoded = base64UrlDecode(token.slice("base64-".length))
  if (decoded == null) return null
  const session = parseJsonSafe(decoded)
  if (!session || typeof session !== "object") return null
  if (!session.access_token && !session.refresh_token) return null
  return session
}

export function encodeArenaSession(session) {
  return `base64-${base64UrlEncode(JSON.stringify(session))}`
}

export function arenaSessionExpiresAt(value, skewSeconds = 0) {
  const session = decodeArenaSession(value)
  if (!session) {
    // JWT-like opaque cookie: read exp from the token itself.
    const exp = jwtExp(value)
    return exp ? exp * 1000 : 0
  }
  const fromSession = Number(session.expires_at)
  if (Number.isFinite(fromSession) && fromSession > 0) {
    return fromSession * 1000 - skewSeconds * 1000
  }
  const fromJwt = jwtExp(session.access_token)
  return fromJwt ? fromJwt * 1000 - skewSeconds * 1000 : 0
}

export function isArenaSessionUsable(value, skewSeconds = 60) {
  const expires = arenaSessionExpiresAt(value)
  if (!expires) return Boolean(value) // unknown format: assume usable
  return Date.now() < expires - skewSeconds * 1000
}

const CHUNK_PAIR_RE = new RegExp(
  `(?:^|[;\\s])(${ARENA_COOKIE_NAME}(?:\\.(\\d+))?)=([^;\\s]+)`,
  "g"
)

// Accepts, in order:
//   1. a JSON cookie export (Cookie-Editor style array, or a {name,value}
//      object) — numbered chunks are joined in order
//   2. a raw Cookie header containing arena-auth-prod-v1(.N)=…
//   3. multi-line / whitespace separated chunks pasted one after another
//   4. a bare `base64-…` value
export function normaliseArenaAuthInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return ""

  if (text.startsWith("[") || text.startsWith("{")) {
    const parsed = parseJsonSafe(text)
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object"
        ? [parsed]
        : []
    const chunks = new Map()
    let base = ""
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue
      const name = String(entry.name || "").trim()
      const value = String(entry.value ?? "").trim()
      if (!name || !value) continue
      const match = name.match(new RegExp(`^${ARENA_COOKIE_NAME}\\.(\\d+)$`))
      if (match) {
        chunks.set(Number(match[1]), value)
      } else if (name === ARENA_COOKIE_NAME && !base) {
        base = value
      }
    }
    if (chunks.size) {
      return [...chunks.keys()]
        .sort((a, b) => a - b)
        .map((index) => chunks.get(index))
        .join("")
    }
    if (base) return base
  }

  const pairs = [...text.matchAll(CHUNK_PAIR_RE)]
  if (pairs.length) {
    const chunks = new Map()
    let base = ""
    for (const [, name, index, value] of pairs) {
      const clean = value.trim().replace(/^["']|["']$/g, "")
      if (!clean) continue
      if (index != null) chunks.set(Number(index), clean)
      else if (name === ARENA_COOKIE_NAME && !base) base = clean
    }
    if (chunks.size) {
      return [...chunks.keys()]
        .sort((a, b) => a - b)
        .map((index) => chunks.get(index))
        .join("")
    }
    if (base) return base
  }

  const whitespaceJoined = text.split(/\s+/).join("")
  if (
    whitespaceJoined.includes(" ") === false &&
    whitespaceJoined.startsWith("base64-") &&
    whitespaceJoined !== text
  ) {
    return whitespaceJoined
  }

  return text
}

// Builds the (name, value) pairs for the Cookie header. Long sessions are
// re-split exactly the way @supabase/ssr chunks them.
export function arenaCookiePairs(value) {
  const token = String(value ?? "").trim()
  if (!token) return []
  if (token.length <= COOKIE_CHUNK_SIZE) {
    return [[ARENA_COOKIE_NAME, token]]
  }
  const pairs = []
  for (let index = 0; index * COOKIE_CHUNK_SIZE < token.length; index += 1) {
    pairs.push([
      `${ARENA_COOKIE_NAME}.${index}`,
      token.slice(index * COOKIE_CHUNK_SIZE, (index + 1) * COOKIE_CHUNK_SIZE)
    ])
  }
  return pairs
}

export function buildArenaCookieHeader({ arenaAuth, cfClearance, cfBm, cfuvid, provisionalUserId } = {}) {
  const parts = []
  const add = (name, value) => {
    const clean = String(value ?? "").trim()
    if (clean) parts.push(`${name}=${clean}`)
  }
  add("cf_clearance", cfClearance)
  add("__cf_bm", cfBm)
  add("_cfuvid", cfuvid)
  add("provisional_user_id", provisionalUserId)
  for (const [name, value] of arenaCookiePairs(arenaAuth)) add(name, value)
  return parts.join("; ")
}

// The Supabase auth base follows from the embedded access token's `iss`
// claim, e.g. https://<project>.supabase.co/auth/v1.
export function supabaseAuthBase(value) {
  const session = decodeArenaSession(value)
  const access = session?.access_token || (String(value ?? "").includes(".") ? value : "")
  const iss = String(jwtPayload(access)?.iss || "")
  if (!iss) return ""
  if (iss.includes("/auth/v1")) return `${iss.split("/auth/v1", 1)[0]}/auth/v1`
  return iss.replace(/\/+$/, "")
}

export function arenaRefreshTokenOf(value) {
  const session = decodeArenaSession(value)
  return String(session?.refresh_token || "").trim()
}

// --- email:password detection --------------------------------------------

// The paste field accepts `email:password` on one line. Anything with an
// "@" before the first ":" and no whitespace is treated as credentials;
// everything else falls through to the cookie normaliser.
export function looksLikeEmailCredentials(raw) {
  const text = String(raw ?? "").trim()
  if (!text || /\s/.test(text)) return null
  const sep = text.indexOf(":")
  if (sep < 1) return null
  const email = text.slice(0, sep)
  const password = text.slice(sep + 1)
  if (!email.includes("@") || !password) return null
  if (text.startsWith("base64-")) return null
  return { email, password }
}

export const ARENA_COOKIE = ARENA_COOKIE_NAME
export const ARENA_CHUNK_SIZE = COOKIE_CHUNK_SIZE
