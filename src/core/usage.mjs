function percentOf(raw) {
  const direct = Number(
    raw.percent ?? raw.used_percent ?? raw.usage_percent ?? raw.utilisation
  )
  if (Number.isFinite(direct)) return Math.max(0, Math.min(direct, 100))

  const used = Number(raw.used ?? raw.consumed ?? raw.spent)
  const total = Number(raw.total ?? raw.limit ?? raw.quota ?? raw.allowance)

  if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
    return Math.max(0, Math.min((used / total) * 100, 100))
  }

  return null
}

export function normaliseUsage(raw, fallbackPlan) {
  if (!raw || typeof raw !== "object") {
    return { plan: fallbackPlan, windows: [] }
  }

  const rawWindows = Array.isArray(raw.windows)
    ? raw.windows
    : Array.isArray(raw.limits)
      ? raw.limits
      : [raw]

  const windows = rawWindows
    .map((entry) => {
      const used = percentOf(entry)
      if (used === null) return null
      return {
        name: entry.window_name || entry.name || entry.period || "Current allowance",
        used,
        resetsAt: entry.resets_at || entry.reset_at || entry.resetsAt || undefined,
        span: Number(entry.span_seconds || entry.span) || undefined
      }
    })
    .filter(Boolean)

  return {
    plan: raw.plan || raw.subscription || raw.tier || fallbackPlan,
    windows
  }
}

/**
 * recordContext(account, used) -> void
 *
 * The run stream reports `{"type":"context","used":N}` — the prompt size the
 * site actually measured. That value used to be parsed and dropped. It is the
 * only real usage signal either lane gives us, so it is kept per account and
 * surfaced as a context-window reading rather than thrown away.
 */
export function recordContext(account, used) {
  const n = Number(used)
  if (!Number.isFinite(n) || n <= 0) return
  const prev = account.state.get("contextUse")
  account.state.set("contextUse", {
    used: n,
    peak: Math.max(n, prev?.peak || 0),
    at: Date.now(),
    turns: (prev?.turns || 0) + 1
  })
}

/**
 * contextUsage(account, { contextLimit }) -> { plan, windows }
 *
 * A real reading, not a guess: the fraction of the model's context window the
 * last turn consumed, plus the peak seen on this account. Returns no windows
 * when nothing has been recorded yet, so a fresh account reports nothing
 * instead of inventing 0%.
 */
export function contextUsage(account, { plan = "Infinall", contextLimit = 200_000 } = {}) {
  const seen = account?.state?.get?.("contextUse")
  if (!seen || !seen.used || !contextLimit) return { plan, windows: [] }

  const pct = (n) => Math.max(0, Math.min(100, (n / contextLimit) * 100))
  return {
    plan,
    windows: [
      {
        name: "Context window",
        used: Number(pct(seen.used).toFixed(2)),
        resetsAt: undefined,
        span: undefined
      },
      ...(seen.peak > seen.used
        ? [
            {
              name: "Context peak",
              used: Number(pct(seen.peak).toFixed(2)),
              resetsAt: undefined,
              span: undefined
            }
          ]
        : [])
    ]
  }
}
