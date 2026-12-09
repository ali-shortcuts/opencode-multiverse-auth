/** HTTP helper with timeouts, status classification and retry-after parsing. */

import { classifyStatus, LaneError, QuotaExceededError, type StatusClass } from "./errors.js";
import { estimateRetryAfterSeconds } from "./quota.js";

export interface HttpRequestInit {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  laneId?: string;
}

export interface HttpResponse {
  status: number;
  readonly ok: boolean;
  statusClass: StatusClass;
  headers: Record<string, string>;
  bodyText(): Promise<string>;
  bodyStream(): AsyncIterable<Uint8Array>;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

export function parseRetryAfter(headers: Record<string, string>): number | undefined {
  const raw = headerValue(headers, "retry-after");
  if (!raw) return undefined;
  return estimateRetryAfterSeconds(raw);
}

/** Structural minimal reader so we never depend on global ReadableStream typing. */
export interface ReadableBody {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    releaseLock(): void;
  };
}

export function streamBody(body: ReadableBody | null): AsyncIterable<Uint8Array> {
  async function* iterate(): AsyncGenerator<Uint8Array> {
    if (!body) return;
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value) yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }
  return iterate();
}

export function stringStream(text: string): AsyncIterable<Uint8Array> {
  async function* iterate(): AsyncGenerator<Uint8Array> {
    yield Buffer.from(text, "utf8");
  }
  return iterate();
}

export async function httpRequest(init: HttpRequestInit): Promise<HttpResponse> {
  const laneId = init.laneId ?? "unknown";
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const onOuterAbort = (): void => controller.abort(init.signal?.reason);
  const outerAborted = init.signal?.aborted === true;
  if (init.signal) {
    init.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  let res: Response;
  try {
    if (outerAborted) throw new Error("aborted before start");
    res = await fetch(init.url, {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      signal: controller.signal
    });
  } catch (err) {
    const timedOut = !outerAborted && controller.signal.aborted;
    throw new LaneError(
      timedOut
        ? `lane "${laneId}" request timed out after ${timeoutMs}ms`
        : `lane "${laneId}" network error: ${err instanceof Error ? err.message : String(err)}`,
      {
        laneId,
        statusClass: timedOut ? "timeout" : "network",
        retryable: true,
        cause: err
      }
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onOuterAbort);
  }

  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const status = res.status;
  const statusClass = classifyStatus(status);
  return {
    status,
    ok: status >= 200 && status < 300,
    statusClass,
    headers,
    bodyText: () => res.text(),
    bodyStream: () => streamBody(res.body as ReadableBody | null)
  };
}

/** Build the right LaneError subtype from a completed (non-OK) HTTP response. */
export async function laneHttpError(res: HttpResponse, laneId: string): Promise<LaneError> {
  if (res.status === 429) {
    return new QuotaExceededError(`lane "${laneId}" was rate limited (HTTP 429)`, {
      laneId,
      statusClass: "429",
      retryAfterSeconds: parseRetryAfter(res.headers) ?? 60
    });
  }
  return new LaneError(`lane "${laneId}" request failed with HTTP ${res.status}`, {
    laneId,
    statusClass: res.statusClass,
    retryable: res.status >= 500
  });
}
