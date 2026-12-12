/**
 * Dynamic model registry. Every lane's model list is fetched at startup and
 * refreshed every 10 minutes; on fetch failure the last known good list is
 * kept and a warning is logged. After the first successful fetch, a lane
 * never falls back to a hardcoded list.
 */

import type { ModelInfo } from "../types.js";
import type { Logger } from "../core/logger.js";

export interface LaneHealthError {
  message: string;
  at: string;
}

export interface ModelRegistryOptions {
  sources: Record<string, () => Promise<ModelInfo[]>>;
  ttlMs?: number;
  logger?: Logger;
  clock?: () => number;
}

interface CacheEntry {
  models: ModelInfo[];
  fetchedAt: number;
}

function copyModels(models: ModelInfo[]): ModelInfo[] {
  return models.map((model) => ({
    ...model,
    ...(model.metadata ? { metadata: { ...model.metadata } } : {})
  }));
}

export class ModelRegistry {
  private readonly sources: Record<string, () => Promise<ModelInfo[]>>;
  private readonly ttlMs: number;
  private readonly logger?: Logger;
  private readonly clock: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly errors = new Map<string, LaneHealthError>();
  private readonly refreshingLanes = new Map<string, Promise<ModelInfo[]>>();
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(options: ModelRegistryOptions) {
    this.sources = options.sources;
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.logger = options.logger;
    this.clock = options.clock ?? (() => Date.now());
  }

  laneIds(): string[] {
    return Object.keys(this.sources);
  }

  async refreshLane(laneId: string): Promise<ModelInfo[]> {
    const source = Object.hasOwn(this.sources, laneId) ? this.sources[laneId] : undefined;
    if (!source) return [];
    const inFlight = this.refreshingLanes.get(laneId);
    if (inFlight) return copyModels(await inFlight);
    const refresh = (async () => {
      try {
        const models = await source();
        this.cache.set(laneId, { models: copyModels(models), fetchedAt: this.clock() });
        this.errors.delete(laneId);
        this.logger?.debug("registry_models_fetched", { lane: laneId, count: models.length });
        return models;
      } catch (err) {
        const hadGood = this.cache.has(laneId);
        const message = err instanceof Error ? err.message : String(err);
        this.errors.set(laneId, { message, at: new Date(this.clock()).toISOString() });
        this.logger?.warn("registry_models_fetch_failed", {
          lane: laneId,
          hadGood,
          error: message
        });
        // keep last known good list; never fall back to a hardcoded list
        // after the first successful fetch
        return this.cache.get(laneId)?.models ?? [];
      }
    })().finally(() => this.refreshingLanes.delete(laneId));
    this.refreshingLanes.set(laneId, refresh);
    return copyModels(await refresh);
  }

  async refreshAll(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      await Promise.allSettled(this.laneIds().map((id) => this.refreshLane(id)));
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  getModels(laneId: string): ModelInfo[] {
    return copyModels(this.cache.get(laneId)?.models ?? []);
  }

  isFresh(laneId: string): boolean {
    const entry = this.cache.get(laneId);
    return !!entry && this.clock() - entry.fetchedAt < this.ttlMs;
  }

  async getOrRefresh(laneId: string): Promise<ModelInfo[]> {
    if (!this.isFresh(laneId)) await this.refreshLane(laneId);
    return this.getModels(laneId);
  }

  lastError(laneId: string): LaneHealthError | undefined {
    return this.errors.get(laneId);
  }

  lastGoodAt(laneId: string): number | null {
    return this.cache.get(laneId)?.fetchedAt ?? null;
  }

  startAutoRefresh(intervalMs?: number): void {
    if (this.refreshTimer) return;
    const interval = intervalMs ?? this.ttlMs;
    this.refreshTimer = setInterval(() => {
      void this.refreshAll();
    }, interval);
    this.refreshTimer.unref?.();
  }

  stopAutoRefresh(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  snapshot(): Record<string, ModelInfo[]> {
    const out: Record<string, ModelInfo[]> = {};
    for (const [laneId, entry] of this.cache) {
      if (entry.models.length > 0) {
        Object.defineProperty(out, laneId, {
          configurable: true,
          enumerable: true,
          value: copyModels(entry.models),
          writable: true
        });
      }
    }
    return out;
  }
}
