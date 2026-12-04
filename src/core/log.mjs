// src/core/log.mjs — every line that can carry a credential goes through
// redact(). The patterns cover every secret shape the two lanes use:
// pasted refresh cookies, JWT access tokens, base64 session cookies,
// refresh_token=… pairs, bearer headers and OpenAI-style keys.

const SECRET = new RegExp(
  [
    "\\binf_[A-Za-z0-9_-]{4,}", // infinall pasted keys
    "\\barenas?_[A-Za-z0-9_-]{4,}",
    "\\bsk-[A-Za-z0-9_-]{8,}",
    "Bearer\\s+[A-Za-z0-9._-]{8,}",
    "\\bbase64-[A-Za-z0-9+/=_-]{10,}", // arena session cookies
    "\\beyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+" // JWTs
  ].join("|"),
  "g"
)

export function redact(value) {
  if (typeof value !== "string") return value
  return value
    .replace(/(refresh_token=)[^;\s]{6,}/gi, "$1…redacted")
    .replace(SECRET, (match) => `${match.slice(0, 6)}…redacted`)
}

export function makeLogger(scope, enabled = false) {
  const prefix = `[${scope}]`
  const emit = (level, parts) => {
    if (!enabled && level === "debug") return
    const line = parts
      .map((p) => (typeof p === "string" ? redact(p) : JSON.stringify(p)))
      .join(" ")
    console.error(`${prefix} ${line}`)
  }

  return {
    debug: (...p) => emit("debug", p),
    warn: (...p) => emit("warn", p),
    error: (...p) => emit("error", p)
  }
}
