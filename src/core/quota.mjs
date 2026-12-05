// src/core/quota.mjs
//
// A quota denial that arrives as HTTP 200.
//
// The nastiest upstream behaviour this plugin faces: the site answers 200 OK,
// streams a normal-looking turn, and the "answer" is a sentence saying you
// have run out. magpie trusts the status, so it records a healthy account, a
// successful turn and zero quota pressure — then the agent receives a refusal
// as if it were the model's reply and builds on it.
//
// Two rules follow:
//   1. A refusal must become a 429 magpie can act on, with a reset time it can
//      read, so the account is rested and the next account is tried.
//   2. A refusal must never be delivered as assistant content, even partly.
//
// Detection is deliberately conservative. A real model can *discuss* quotas
// ("your limit resets monthly"), so a phrase only counts when the reply is
// short and starts near the beginning — the shape of a canned notice, not the
// shape of prose.

const MESSAGE_LIMIT = 400

// Ordered most specific first. Each entry is [pattern, kind].
const PATTERNS = [
  [/\b(reached|hit|exceeded)\s+(your\s+)?(daily|hourly|monthly|weekly|free)?\s*(message|request|chat|usage|quota)?\s*(limit|quota|cap)\b/i, "limit"],
  [/\b(message|request|usage|chat)\s+limit\s+(has\s+been\s+)?(reached|exceeded|hit)\b/i, "limit"],
  [/\bplease\s+wait\s+\d+\s*(seconds?|minutes?)\b/i, "ratelimit"],
  [/\bquota\s+(exceeded|exhausted|reached|depleted)\b/i, "limit"],
  [/\b(out\s+of|no)\s+(messages|credits|quota)\s+(left|remaining|today)\b/i, "limit"],
  [/\bupgrade\s+(to|your)\s+(plan|subscription|pro)\b/i, "plan"],
  [/\b(resets?|renews?)\s+(in|at|on)\s+\S/i, "reset"],
  [/\b(limit|quota)\s+(resets?|renews?)\b/i, "reset"],
  [/\brate\s+limit(ed)?\b.*\b(try again|wait|resets?)\b/i, "ratelimit"],
  [/\btoo\s+many\s+requests\b/i, "ratelimit"],
  [/\bplease\s+(wait|try\s+again)\s+(a|in)\s+\d/i, "ratelimit"]
]

// A very short reply is the strongest signal on its own.
const HARD_PATTERNS = [
  [/\byou(?:'ve|\s+have)\s+(reached|hit|exceeded)\b/i, "limit"],
  [/\byou\s+are\s+out\s+of\b/i, "limit"],
  [/\bno\s+(more\s+)?messages\s+(left|remaining)\b/i, "limit"]
]

/**
 * classify(text, { truncated }) -> { denial: boolean, kind, resetAt, matched }
 *
 * `truncated` marks the caller's own elision ("…"). A refusal notice is short,
 * so a long answer that merely mentions a limit is allowed through.
 */
export function classify(text, { truncated = false } = {}) {
  const raw = String(text ?? "").trim()
  if (!raw) return { denial: false }

  const preNotice = /^\(?\s*(note|notice|system)\s*:/i.test(raw)
  const long = raw.length > MESSAGE_LIMIT || truncated

  // A long or truncated reply is prose, not a canned notice — unless it opens
  // with an explicit notice prefix.
  if (long && !preNotice) {
    for (const [re, kind] of HARD_PATTERNS) {
      // Still catch "You have reached your limit" as the first sentence of an
      // otherwise long reply, but only at the very start.
      const head = raw.slice(0, 140)
      if (re.test(head)) return { denial: true, kind, resetAt: resetFrom(head), matched: head.slice(0, 140) }
    }
    return { denial: false }
  }

  for (const [re, kind] of HARD_PATTERNS) {
    if (re.test(raw)) return { denial: true, kind, resetAt: resetFrom(raw), matched: firstLine(raw) }
  }
  for (const [re, kind] of PATTERNS) {
    if (re.test(raw)) return { denial: true, kind, resetAt: resetFrom(raw), matched: firstLine(raw) }
  }
  return { denial: false }
}

function firstLine(text) {
  return text.split(/\r?\n/).find((l) => l.trim())?.slice(0, 160) || ""
}

/**
 * resetFrom(text) -> epoch ms | null
 *
 * Pulls a usable reset instant out of the notice. magpie needs a readable
 * reset time to rest the account instead of hammering it; a bare "try again
 * later" is not enough, so this returns null rather than guessing wildly when
 * nothing concrete is present.
 */
export function resetFrom(text, { now = Date.now() } = {}) {
  const s = String(text ?? "")

  // "resets in 4 hours", "try again in 30 minutes", "in 2h"
  const rel = s.match(/\b(?:resets?|renews?|try\s+again|available)\s+in\s+(?:about\s+)?(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i)
  if (rel) {
    const n = Number(rel[1])
    const unit = rel[2].toLowerCase()
    const ms = unit.startsWith("s") ? 1_000 : unit.startsWith("m") ? 60_000 : unit.startsWith("h") ? 3_600_000 : 86_400_000
    if (Number.isFinite(n) && n >= 0) return now + Math.round(n * ms)
  }

  // "resets at 14:30", "resets at 14:30 UTC"
  const clock = s.match(/\b(?:resets?|renews?)\s+(?:at|on)\s+(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i)
  if (clock) {
    let h = Number(clock[1])
    const m = Number(clock[2])
    const ampm = clock[3]?.toLowerCase()
    if (ampm === "pm" && h < 12) h += 12
    if (ampm === "am" && h === 12) h = 0
    if (h >= 0 && h < 24 && m >= 0 && m < 60) {
      const d = new Date(now)
      d.setHours(h, m, 0, 0)
      // A clock time already past today belongs to tomorrow.
      if (d.getTime() <= now) d.setDate(d.getDate() + 1)
      return d.getTime()
    }
  }

  // "tomorrow"
  if (/\btomorrow\b/i.test(s)) return now + 86_400_000
  return null
}

/**
 * asRateLimit(classification, { headers }) -> { status, body, retryAfter }
 *
 * The shape magpie expects for a 429. Retry-After is seconds, because that is
 * what the header carries downstream.
 */
export function asRateLimit(hit, { label = "provider", now = Date.now() } = {}) {
  // A hit from classify() was scored against Date.now(). Rescore the excerpt
  // against the caller's clock: tests need to, and a hit that sat in a queue
  // should report a reset relative to when it is actually being sent.
  const resetAt =
    (hit?.matched ? resetFrom(hit.matched, { now }) : null) ??
    (hit?.resetAt && hit.resetAt - now > 0 ? hit.resetAt : null)
  const retryAfter = resetAt ? Math.max(1, Math.ceil((resetAt - now) / 1000)) : null
  const when = resetAt ? new Date(resetAt).toISOString() : null
  return {
    status: 429,
    retryAfter,
    body: {
      error: {
        message:
          `${label} declined the request inside a 200 response: ` +
          `${hit?.matched || "quota exhausted"}.` +
          (when ? ` The account is rested until ${when}.` : " No reset time was given."),
        type: "rate_limit_error",
        code: "quota_exhausted",
        reset_at: when
      }
    }
  }
}
