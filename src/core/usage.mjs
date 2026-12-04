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
