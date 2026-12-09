/**
 * Per-lane (and per-account) circuit breaker: CLOSED, OPEN, HALF_OPEN.
 * After N consecutive failures the lane is skipped for a cooldown period.
 */

import { CircuitOpenError } from "./errors.js";

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  clock?: () => number;
}

export class CircuitBreaker {
  readonly key: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly clock: () => number;
  private _state: CircuitState = "CLOSED";
  private failures = 0;
  private openedAt = 0;
  private probeInFlight = false;

  constructor(key: string, options: CircuitBreakerOptions = {}) {
    this.key = key;
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 60_000;
    this.clock = options.clock ?? (() => Date.now());
  }

  get state(): CircuitState {
    return this._state;
  }

  canAttempt(): boolean {
    if (this._state === "CLOSED") return true;
    const now = this.clock();
    if (this._state === "OPEN") {
      if (now - this.openedAt >= this.cooldownMs) {
        this._state = "HALF_OPEN";
        this.probeInFlight = false;
      } else {
        return false;
      }
    }
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.probeInFlight = false;
    this._state = "CLOSED";
  }

  recordFailure(): void {
    this.probeInFlight = false;
    if (this._state === "HALF_OPEN") {
      this.open();
      return;
    }
    this.failures += 1;
    if (this.failures >= this.failureThreshold) this.open();
  }

  assertClosed(): void {
    if (!this.canAttempt()) {
      throw new CircuitOpenError(`circuit "${this.key}" is OPEN`, {
        laneId: this.key.split("#")[0] ?? this.key
      });
    }
  }

  snapshot(): { state: CircuitState; failures: number; openedAt: number } {
    return { state: this._state, failures: this.failures, openedAt: this.openedAt };
  }

  private open(): void {
    this._state = "OPEN";
    this.openedAt = this.clock();
  }
}

export class BreakerRegistry {
  private breakers = new Map<string, CircuitBreaker>();
  private readonly options: CircuitBreakerOptions;

  constructor(options: CircuitBreakerOptions = {}) {
    this.options = options;
  }

  for(key: string): CircuitBreaker {
    let breaker = this.breakers.get(key);
    if (!breaker) {
      breaker = new CircuitBreaker(key, this.options);
      this.breakers.set(key, breaker);
    }
    return breaker;
  }

  all(): CircuitBreaker[] {
    return [...this.breakers.values()];
  }
}
