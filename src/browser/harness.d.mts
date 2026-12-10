import type { SiteId } from "../../dist/config.js";
export interface HarnessMessage { role: "system" | "developer" | "user" | "assistant"; content: string }
export interface HarnessIdentity { site: SiteId; agent: string; conversationId: string }
export interface HarnessChat extends HarnessIdentity { model: string; messages: HarnessMessage[] }
export interface HarnessResult { text: string; conversationId: string; cached: boolean }
export type HarnessConnections = Partial<Record<SiteId, string>>;
export const MAX_HARNESS_CALLS: 32;
export function connectionsFile(): string;
export function readHarnessConnections(file?: string): Readonly<HarnessConnections>;
export interface ConnectionSaveResult { cleanupPending: boolean }
export function rememberConnection(site: SiteId, profile: string, file?: string): Promise<ConnectionSaveResult>;
export class BrowserHarness {
  constructor(options?: { connections?: HarnessConnections });
  listSites(): Array<{ id: SiteId; name: string; connectionConfigured: boolean; mappingReady: boolean; liveChatVerified: false }>;
  models(input: { site: SiteId }, signal?: AbortSignal): Promise<{ site: SiteId; models: Array<{ id: string; name: string }>; capabilities: { textOnly: true; nativeTools: false; nativeStreaming: false } }>;
  chat(input: HarnessChat, signal?: AbortSignal): Promise<HarnessResult>;
  closeConversation(input: HarnessIdentity, signal?: AbortSignal): Promise<{ closed: boolean; message: string }>;
  dispose(): Promise<void>;
}
