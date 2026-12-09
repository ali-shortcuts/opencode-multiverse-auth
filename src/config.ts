/** Plugin configuration: file merge, defaults and per-lane options. */

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_FALLBACK_PRIORITY = ["g4f", "gemma", "duckai", "infinall", "arena", "askai", "t3"];

/** Anonymous lanes first; the legacy lanes and BYOK lanes complete the chain. */
export const DEFAULT_ENABLED_LANES = ["g4f", "gemma", "duckai", "askai", "t3"];

export const DEFAULT_G4F_BASE_URLS = [
  "https://g4f.space/api/auto",
  "https://g4f.space/api/groq",
  "https://g4f.space/api/gemini",
  "https://g4f.space/api/pollinations",
  "https://g4f.space/api/nvidia"
];

export interface DuckAiLaneConfig {
  baseUrl?: string;
  /** "auto" tries the JS sandbox first, then Playwright. */
  solver?: "auto" | "quickjs" | "playwright";
  /** URL of the DuckDuckGo challenge bundle; community-maintained, see README. */
  challengeBundleUrl?: string;
  /** Global expression that resolves to the challenge entry function. */
  challengeEntry?: string;
  sessionTtlMs?: number;
  statusTimeoutMs?: number;
}

export interface G4fLaneConfig {
  baseUrls?: string[];
  timeoutMs?: number;
}

export interface GemmaLaneConfig {
  baseUrl?: string;
  timeoutMs?: number;
}

export interface AskAiLaneConfig {
  baseUrl?: string;
  timeoutMs?: number;
}

export interface T3LaneConfig {
  baseUrl?: string;
  transport?: "auto" | "wreq" | "cycletls" | "fetch";
  impersonate?: string;
  maxBundleChunks?: number;
  maxToolRetries?: number;
  timeoutMs?: number;
}

export interface LegacyLaneConfig {
  enabled?: boolean;
  baseUrl?: string;
}

export interface MultiverseConfig {
  enabledLanes?: string[];
  fallbackPriority?: string[];
  registry?: { ttlMs?: number; refreshIntervalMs?: number };
  breaker?: { failureThreshold?: number; cooldownMs?: number };
  lanes?: {
    duckai?: DuckAiLaneConfig;
    g4f?: G4fLaneConfig;
    gemma?: GemmaLaneConfig;
    askai?: AskAiLaneConfig;
    t3?: T3LaneConfig;
    infinall?: LegacyLaneConfig;
    arena?: LegacyLaneConfig;
  };
  vaultDir?: string;
  logLevel?: "debug" | "info" | "warn" | "error";
}

export function configDir(): string {
  return process.env.MULTIVERSE_CONFIG_DIR ?? path.join(os.homedir(), ".config", "opencode-multiverse-auth");
}

export function resolveConfig(partial?: MultiverseConfig): MultiverseConfig {
  let fileConfig: MultiverseConfig = {};
  const file = path.join(configDir(), "config.json");
  try {
    if (existsSync(file)) {
      fileConfig = JSON.parse(readFileSync(file, "utf8")) as MultiverseConfig;
    }
  } catch {
    // config file is optional; a malformed file is ignored
  }

  const merged: MultiverseConfig = {
    ...fileConfig,
    ...partial,
    registry: { ...fileConfig.registry, ...partial?.registry },
    breaker: { ...fileConfig.breaker, ...partial?.breaker },
    lanes: {
      duckai: { ...fileConfig.lanes?.duckai, ...partial?.lanes?.duckai },
      g4f: { ...fileConfig.lanes?.g4f, ...partial?.lanes?.g4f },
      gemma: { ...fileConfig.lanes?.gemma, ...partial?.lanes?.gemma },
      askai: { ...fileConfig.lanes?.askai, ...partial?.lanes?.askai },
      t3: { ...fileConfig.lanes?.t3, ...partial?.lanes?.t3 },
      infinall: { ...fileConfig.lanes?.infinall, ...partial?.lanes?.infinall },
      arena: { ...fileConfig.lanes?.arena, ...partial?.lanes?.arena }
    }
  };

  merged.enabledLanes ??= [...DEFAULT_ENABLED_LANES];
  merged.fallbackPriority ??= [...DEFAULT_FALLBACK_PRIORITY];
  merged.registry ??= {};
  merged.registry.ttlMs ??= 10 * 60_000;
  merged.registry.refreshIntervalMs ??= 10 * 60_000;
  merged.breaker ??= {};
  merged.breaker.failureThreshold ??= 3;
  merged.breaker.cooldownMs ??= 60_000;
  return merged;
}
