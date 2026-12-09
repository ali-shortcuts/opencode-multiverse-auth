/**
 * Quota-as-200 detection: some lanes answer HTTP 200 with a quota message in
 * the body. The first 160 characters of any reply are inspected before the
 * response is committed to the caller — streaming lanes buffer chunks until
 * the verdict, so no part of a quota message leaks downstream.
 */

import { QuotaExceededError } from "./errors.js";
import type { ChatChunk } from "../types.js";

export const QUOTA_TEXT_RE =
  /(daily limit|rate limit|quota exceeded|too many requests|usage limit)/i;
export const QUOTA_WINDOW_CHARS = 160;
export const DEFAULT_QUOTA_RETRY_AFTER_SECONDS = 60;

export function looksLikeQuotaMessage(sample: string): boolean {
  return QUOTA_TEXT_RE.test(sample.slice(0, QUOTA_WINDOW_CHARS));
}

export function assertNotQuotaContent(laneId: string, content: string, retryAfterHeader?: string): void {
  if (looksLikeQuotaMessage(content)) {
    throw new QuotaExceededError(
      `lane "${laneId}" returned a quota message inside a 200 response`,
      {
        laneId,
        statusClass: "429",
        retryAfterSeconds: estimateRetryAfterSeconds(retryAfterHeader)
      }
    );
  }
}

export async function* quotaGuardedStream(
  laneId: string,
  source: AsyncIterable<ChatChunk>,
  options?: { retryAfterHeader?: string; onQuota?: () => void }
): AsyncGenerator<ChatChunk> {
  let window = "";
  let pending: ChatChunk[] = [];
  let checked = false;

  const fail = (): QuotaExceededError => {
    options?.onQuota?.();
    return new QuotaExceededError(
      `lane "${laneId}" returned a quota message inside a 200 stream`,
      {
        laneId,
        statusClass: "429",
        retryAfterSeconds: estimateRetryAfterSeconds(options?.retryAfterHeader)
      }
    );
  };

  for await (const chunk of source) {
    if (checked) {
      yield chunk;
      continue;
    }
    pending.push(chunk);
    window += chunk.delta ?? "";
    if (window.length >= QUOTA_WINDOW_CHARS || QUOTA_TEXT_RE.test(window)) {
      checked = true;
      if (QUOTA_TEXT_RE.test(window.slice(0, QUOTA_WINDOW_CHARS))) throw fail();
      for (const buffered of pending) yield buffered;
      pending = [];
    }
  }

  if (!checked && pending.length > 0) {
    if (QUOTA_TEXT_RE.test(window.slice(0, QUOTA_WINDOW_CHARS))) throw fail();
    for (const buffered of pending) yield buffered;
  }
}

export function estimateRetryAfterSeconds(header?: string): number {
  if (header) {
    const trimmed = header.trim();
    const asNumber = Number(trimmed);
    if (trimmed.length > 0 && Number.isFinite(asNumber) && asNumber >= 0) {
      return Math.ceil(asNumber);
    }
    const asDate = Date.parse(trimmed);
    if (!Number.isNaN(asDate)) {
      return Math.max(1, Math.ceil((asDate - Date.now()) / 1000));
    }
  }
  return DEFAULT_QUOTA_RETRY_AFTER_SECONDS;
}
