/**
 * Session vault: AES-256-GCM encrypted credential store with 0600 file
 * permissions. Key material comes from a user passphrase (env
 * MULTIVERSE_VAULT_PASSPHRASE) or an auto-generated 0600 secret.key file.
 * Anonymous lanes only store non-sensitive config here.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import * as nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VaultAuthError, VaultCorruptError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";

export interface FileSystemLike {
  existsSync(path: string): boolean;
  readFileSync(path: string): Buffer;
  writeFileSync(path: string, data: string | Buffer): void;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  chmodSync?(path: string, mode: number): void;
  unlinkSync?(path: string): void;
}

export const nodeFileSystem: FileSystemLike = {
  existsSync: (p) => nodeFs.existsSync(p),
  readFileSync: (p) => nodeFs.readFileSync(p),
  writeFileSync: (p, d) => nodeFs.writeFileSync(p, d),
  mkdirSync: (p, o) => nodeFs.mkdirSync(p, o ?? { recursive: true }),
  chmodSync: (p, m) => {
    try {
      nodeFs.chmodSync(p, m);
    } catch {
      // chmod is a no-op on some filesystems (e.g. Windows)
    }
  },
  unlinkSync: (p) => {
    try {
      nodeFs.unlinkSync(p);
    } catch {
      // ignore
    }
  }
};

export type VaultSecretKind = "api_key" | "cookies" | "config";

export interface VaultRecord {
  laneId: string;
  accountId: string;
  kind: VaultSecretKind;
  value: string;
  expiresAt?: string;
  updatedAt: string;
  meta?: Record<string, string>;
}

export interface KeyMaterialSource {
  material(): Buffer;
}

export class PassphraseKeySource implements KeyMaterialSource {
  constructor(private readonly passphrase: string) {}

  material(): Buffer {
    return Buffer.from(this.passphrase, "utf8");
  }
}

export class SecretFileKeySource implements KeyMaterialSource {
  private cached: Buffer | undefined;

  constructor(
    private readonly dir: string,
    private readonly fs: FileSystemLike = nodeFileSystem
  ) {}

  material(): Buffer {
    if (this.cached) return this.cached;
    const file = path.join(this.dir, "secret.key");
    if (this.fs.existsSync(file)) {
      this.cached = this.fs.readFileSync(file);
    } else {
      this.cached = randomBytes(32);
      this.fs.mkdirSync(this.dir, { recursive: true });
      this.fs.writeFileSync(file, this.cached);
      this.fs.chmodSync?.(file, 0o600);
    }
    return this.cached;
  }
}

const VAULT_FORMAT = "opencode-multiverse-auth/vault" as const;

interface VaultEnvelope {
  format: typeof VAULT_FORMAT;
  version: 1;
  kdf: { algo: "scrypt"; salt: string; N: number; r: number; p: number };
  iv: string;
  tag: string;
  ct: string;
}

export interface SessionVaultOptions {
  dir?: string;
  file?: string;
  keySource?: KeyMaterialSource;
  fs?: FileSystemLike;
  logger?: Logger;
}

export function isExpired(record: VaultRecord, now = new Date()): boolean {
  if (!record.expiresAt) return false;
  const ts = Date.parse(record.expiresAt);
  return Number.isFinite(ts) && ts <= now.getTime();
}

export class SessionVault {
  private readonly filePath: string;
  private readonly fs: FileSystemLike;
  private readonly keySource: KeyMaterialSource;
  private readonly logger?: Logger;
  private cache: Map<string, VaultRecord> | null = null;

  constructor(options: SessionVaultOptions = {}) {
    const dir = options.dir ?? defaultVaultDir();
    this.fs = options.fs ?? nodeFileSystem;
    this.filePath = options.file ?? path.join(dir, "vault.json");
    this.keySource = options.keySource ?? defaultKeySource(dir, this.fs);
    this.logger = options.logger;
  }

  get vaultFilePath(): string {
    return this.filePath;
  }

  static recordKey(laneId: string, accountId = "default"): string {
    return `${laneId}#${accountId}`;
  }

  async setSecret(
    record: Omit<VaultRecord, "updatedAt" | "accountId"> & {
      accountId?: string;
      updatedAt?: string;
    }
  ): Promise<void> {
    const full: VaultRecord = {
      ...record,
      accountId: record.accountId ?? "default",
      updatedAt: record.updatedAt ?? new Date().toISOString()
    };
    const map = this.load();
    map.set(SessionVault.recordKey(full.laneId, full.accountId), full);
    this.persist(map);
    this.logger?.debug("vault_secret_set", { lane: full.laneId, kind: full.kind });
  }

  async getSecret(laneId: string, accountId = "default"): Promise<VaultRecord | null> {
    const record = this.load().get(SessionVault.recordKey(laneId, accountId)) ?? null;
    if (record && isExpired(record)) return null;
    return record;
  }

  async removeSecret(laneId: string, accountId = "default"): Promise<boolean> {
    const map = this.load();
    const key = SessionVault.recordKey(laneId, accountId);
    if (!map.has(key)) return false;
    map.delete(key);
    this.persist(map);
    return true;
  }

  async listLaneIds(): Promise<string[]> {
    return [...new Set([...this.load().values()].map((r) => r.laneId))];
  }

  async listRecords(): Promise<VaultRecord[]> {
    return [...this.load().values()];
  }

  private load(): Map<string, VaultRecord> {
    if (this.cache) return this.cache;
    if (!this.fs.existsSync(this.filePath)) {
      this.cache = new Map();
      return this.cache;
    }
    let envelope: VaultEnvelope;
    try {
      envelope = JSON.parse(this.fs.readFileSync(this.filePath).toString("utf8")) as VaultEnvelope;
    } catch (err) {
      throw new VaultCorruptError("vault file is not valid JSON", { cause: err });
    }
    if (envelope?.format !== VAULT_FORMAT || envelope.version !== 1) {
      throw new VaultCorruptError("unsupported vault format");
    }
    const key = deriveKey(
      this.keySource.material(),
      Buffer.from(envelope.kdf.salt, "base64"),
      envelope.kdf
    );
    let plain: string;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      plain = Buffer.concat([
        decipher.update(Buffer.from(envelope.ct, "base64")),
        decipher.final()
      ]).toString("utf8");
    } catch (err) {
      throw new VaultAuthError("cannot decrypt vault (wrong passphrase or corrupted file)", {
        cause: err
      });
    }
    let records: VaultRecord[];
    try {
      records = JSON.parse(plain) as VaultRecord[];
    } catch (err) {
      throw new VaultCorruptError("vault plaintext is not valid JSON", { cause: err });
    }
    this.cache = new Map(records.map((r) => [SessionVault.recordKey(r.laneId, r.accountId), r]));
    return this.cache;
  }

  private persist(map: Map<string, VaultRecord>): void {
    const salt = randomBytes(16);
    const kdf = { algo: "scrypt" as const, N: 16384, r: 8, p: 1 };
    const key = deriveKey(this.keySource.material(), salt, kdf);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([
      cipher.update(JSON.stringify([...map.values()]), "utf8"),
      cipher.final()
    ]);
    const envelope: VaultEnvelope = {
      format: VAULT_FORMAT,
      version: 1,
      kdf: { ...kdf, salt: salt.toString("base64") },
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ct: ct.toString("base64")
    };
    this.fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.fs.writeFileSync(this.filePath, JSON.stringify(envelope, null, 2));
    this.fs.chmodSync?.(this.filePath, 0o600);
    this.cache = map;
  }
}

function deriveKey(
  material: Buffer,
  salt: Buffer,
  kdf: { N: number; r: number; p: number }
): Buffer {
  return scryptSync(material, salt, 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 128 * 1024 * 1024
  });
}

function defaultVaultDir(): string {
  return process.env.MULTIVERSE_CONFIG_DIR ?? path.join(os.homedir(), ".config", "opencode-multiverse-auth");
}

function defaultKeySource(dir: string, fs: FileSystemLike): KeyMaterialSource {
  const passphrase = process.env.MULTIVERSE_VAULT_PASSPHRASE;
  if (passphrase) return new PassphraseKeySource(passphrase);
  return new SecretFileKeySource(dir, fs);
}
