export function isLoopback(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  )
}

export function normaliseBaseURL(value, label = "API") {
  if (!value) throw new Error(`${label}: no base URL given.`)
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label}: "${value}" is not a valid URL.`)
  }
  if (url.protocol !== "https:" && !isLoopback(url.hostname)) {
    throw new Error(`${label} must use HTTPS unless it runs on loopback.`)
  }
  url.pathname = url.pathname.replace(/\/+$/, "")
  url.search = ""
  url.hash = ""
  return url.toString().replace(/\/$/, "")
}

export function sameOrigin(input, baseURL) {
  const target =
    input instanceof Request
      ? new URL(input.url)
      : new URL(String(input), `${baseURL}/`)
  const allowed = new URL(baseURL)
  if (target.origin !== allowed.origin) {
    throw new Error(`Blocked request to unexpected origin: ${target.origin}`)
  }
  return target
}

export function joinPath(baseURL, path = "") {
  if (!path) return new URL(baseURL)
  return new URL(`${baseURL}${path.startsWith("/") ? path : `/${path}`}`)
}
