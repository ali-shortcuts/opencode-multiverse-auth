function requestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `mv-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export function signedHeaders(init, token, meta) {
  const headers = new Headers(init?.headers)

  headers.delete("cookie")
  headers.delete("set-cookie")
  headers.delete("proxy-authorization")
  headers.delete("x-api-key")

  if (meta.authScheme === "none") {
    headers.delete("authorization")
  } else if (meta.authScheme === "x-api-key") {
    headers.set("x-api-key", token)
  } else {
    headers.set("authorization", `${meta.authPrefix || "Bearer"} ${token}`)
  }

  headers.set("accept", headers.get("accept") || "application/json")
  headers.set("user-agent", meta.userAgent)
  headers.set("x-client", meta.clientTag || "magpie")
  headers.set("x-request-id", headers.get("x-request-id") || requestId())

  for (const [key, value] of Object.entries(meta.extraHeaders || {})) {
    if (value != null) headers.set(key, String(value))
  }

  return headers
}
