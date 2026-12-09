// Passive browser-event COUNTS only, not an upstream transport. Never reads
// request/response bodies, headers, tokens, endpoint paths, console text or HAR.
export function observeBrowserNetwork(page, origin) {
  const requests = new WeakMap(), groups = new Map()
  const types = new Set(["document", "stylesheet", "image", "media", "font", "script", "texttrack", "xhr", "fetch", "eventsource", "websocket", "manifest"])
  let accepted = 0, capped = false
  const started = (request) => {
    if (requests.has(request)) return
    if (++accepted > 2000) { capped = true; return }
    const type = types.has(request.resourceType()) ? request.resourceType() : "other"
    let relation = "unknown-origin"
    try { relation = new URL(request.url()).origin === origin ? "site-origin" : "other-origin" } catch {}
    const key = `${type}:${relation}`
    if (!groups.has(key)) groups.set(key, { type, relation, started: 0, finished: 0, failed: 0, pending: 0, statuses: {}, failures: {} })
    const group = groups.get(key)
    group.started++; group.pending++
    requests.set(request, { group, ended: false })
  }
  const ended = (request, failed) => {
    const entry = requests.get(request)
    if (!entry || entry.ended) return
    entry.ended = true
    entry.group.pending--
    if (failed) {
      entry.group.failed++
      const code = String(request.failure()?.errorText || "").match(/^net::ERR_[A-Z_]+$/)?.[0] || "UNCLASSIFIED_FAILURE"
      entry.group.failures[code] = (entry.group.failures[code] || 0) + 1
    } else entry.group.finished++
  }
  const finished = (request) => ended(request, false)
  const failed = (request) => ended(request, true)
  const response = (response) => {
    const entry = requests.get(response.request())
    if (!entry) return
    const status = response.status()
    if (!Number.isInteger(status) || status < 100 || status > 599) return
    entry.group.statuses[status] = (entry.group.statuses[status] || 0) + 1
  }
  page.on("request", started); page.on("requestfinished", finished); page.on("requestfailed", failed); page.on("response", response)
  return {
    summary: () => ({ capped, groups: [...groups.values()].map((group) => ({ ...group, statuses: { ...group.statuses }, failures: { ...group.failures } })) }),
    dispose: () => { page.off("request", started); page.off("requestfinished", finished); page.off("requestfailed", failed); page.off("response", response) }
  }
}
