export async function readError(response) {
  const type = response.headers.get("content-type") || ""
  try {
    if (type.includes("application/json")) {
      const body = await response.json()
      return (
        body?.error?.message ||
        body?.error ||
        body?.message ||
        body?.detail ||
        `HTTP ${response.status}`
      )
    }
    const text = await response.text()
    return text.slice(0, 300) || `HTTP ${response.status}`
  } catch {
    return `HTTP ${response.status}`
  }
}

export function retryableStatus(status) {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  )
}

export function isAbsent(status) {
  return status === 404 || status === 405 || status === 501
}

export function isAuthFailure(status) {
  return status === 401 || status === 403
}
