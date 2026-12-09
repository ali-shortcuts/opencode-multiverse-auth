/** Error taxonomy shared by all lanes. Never embeds raw response bodies. */

export type StatusClass =
  | "2xx"
  | "3xx"
  | "4xx"
  | "401"
  | "403"
  | "418"
  | "429"
  | "5xx"
  | "network"
  | "timeout"
  | "unknown";

export function classifyStatus(status: number): StatusClass {
  if (status === 401) return "401";
  if (status === 403) return "403";
  if (status === 418) return "418";
  if (status === 429) return "429";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "unknown";
}

export interface LaneErrorOptions {
  laneId: string;
  statusClass?: StatusClass;
  retryable?: boolean;
  cause?: unknown;
}

export class LaneError extends Error {
  readonly laneId: string;
  readonly statusClass: StatusClass;
  readonly retryable: boolean;

  constructor(message: string, options: LaneErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LaneError";
    this.laneId = options.laneId;
    this.statusClass = options.statusClass ?? "unknown";
    this.retryable = options.retryable ?? true;
  }
}

export class QuotaExceededError extends LaneError {
  readonly retryAfterSeconds: number;

  constructor(message: string, options: LaneErrorOptions & { retryAfterSeconds?: number }) {
    super(message, options);
    this.name = "QuotaExceededError";
    this.retryAfterSeconds = options.retryAfterSeconds ?? 60;
  }
}

export class AuthRequiredError extends LaneError {
  constructor(message: string, options: LaneErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = "AuthRequiredError";
  }
}

/** Thrown on Duck.ai 418 ERR_BN_LIMIT; the lane stays banned for the process lifetime. */
export class BannedError extends LaneError {
  constructor(message: string, options: LaneErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = "BannedError";
  }
}

export class CaptchaRequiredError extends LaneError {
  constructor(message: string, options: LaneErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = "CaptchaRequiredError";
  }
}

export class CircuitOpenError extends LaneError {
  constructor(message: string, options: LaneErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = "CircuitOpenError";
  }
}

export class UnsupportedFeatureError extends LaneError {
  constructor(message: string, options: LaneErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = "UnsupportedFeatureError";
  }
}

export class VaultError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "VaultError";
  }
}

export class VaultAuthError extends VaultError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VaultAuthError";
  }
}

export class VaultCorruptError extends VaultError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VaultCorruptError";
  }
}
