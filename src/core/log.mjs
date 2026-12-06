// @ts-check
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
    "\\beyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+", // JWTs
    // The Arena session cookie by name. It holds a base64 chunk that the
    // base64- rule above does not always catch, and it is the single most
    // sensitive value the plugin handles: a full browser session.
    // Stop at cookie separators and at JSON quoting, or the match eats the
    // closing quote and breaks the log line it was protecting.
    "\\barena-auth-prod-v1(?:\\.\\d+)?=[^;\\s\"'}]+",
    // Any cookie pair whose name looks like a session carrier.
    "\\b(?:session|sid|sessionid|auth|token)="
      + "[A-Za-z0-9._+/=%-]{12,}"
  ].join("|"),
  "g"
)

/**
 * redact(value) -> the value with every known secret shape replaced.
 * Non-strings pass through unchanged (a number is never a credential).
 * The overload keeps the caller's type: a string in, a string out.
 *
 * @overload
 * @param {string} value
 * @returns {string}
 * @overload
 * @param {unknown} value
 * @returns {unknown}
 * @param {unknown} value
 */
export function redact(value) {
  if (typeof value !== "string") return value
  return value
    // A URL with userinfo (https://user:pass@host/) is a credential in
    // disguise: strip it before any other rule runs, in logs and in errors.
    .replace(
      /([a-z][a-z0-9+.-]*:\/\/)([^/?#\s:@]+)(?::[^/?#\s@]*)?@/gi,
      "$1…redacted@"
    )
    // An email:password paste (the Arena sign-in format) is one credential:
    // the whole pair goes, not just the password. The password part needs
    // at least 6 characters so a bare host:port (user@host:443) is not
    // mistaken for one.
    .replace(
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}:[^\s;,"'}]{6,}/g,
      "…redacted"
    )
    .replace(/(refresh_token=)[^;\s]{6,}/gi, "$1…redacted")
    .replace(SECRET, (match) => `${match.slice(0, 6)}…redacted`)
}

/**
 * @param {string} scope
 * @param {boolean} [enabled]
 * @returns {{ debug: function(...unknown): void, warn: function(...unknown): void, error: function(...unknown): void }}
 */
export function makeLogger(scope, enabled = false) {
  const prefix = `[${scope}]`
  /** @param {string} level @param {unknown[]} parts */
  const emit = (level, parts) => {
    if (!enabled && level === "debug") return
    const line = parts
      // Redact *after* stringifying: a credential inside an object was
      // reaching the log intact because JSON.stringify ran second.
      .map((/** @type {unknown} */ p) => {
        if (typeof p === "string") return redact(p)
        try {
          return redact(JSON.stringify(p))
        } catch {
          return "[unserialisable]"
        }
      })
      .join(" ")
    console.error(`${prefix} ${line}`)
  }

  return {
    /** @param {...unknown} p */
    debug: (...p) => emit("debug", p),
    /** @param {...unknown} p */
    warn: (...p) => emit("warn", p),
    /** @param {...unknown} p */
    error: (...p) => emit("error", p)
  }
}
