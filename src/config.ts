/** Browser-only public configuration. No endpoint, credential or solver options. */
export type SiteId = "duckai" | "g4f" | "askai" | "t3-chat" | "gemma" | "infinall" | "arena";
export interface BrowserSelectors {
  composer?: string;
  send?: string;
  newChat?: string;
  assistant?: string;
  busy?: string;
  /** A completion marker INSIDE the new assistant element. */
  done?: string;
  error?: string;
  modelSelect?: string;
  modelTrigger?: string;
  modelOptions?: string;
  modelIdAttribute?: string;
}
export interface BrowserSiteOptions {
  selectors?: BrowserSelectors;
  channel?: "chrome" | "msedge" | "chromium";
  executablePath?: string;
  timeoutMs?: number;
  maxConversations?: number;
  conversationIdleMs?: number;
}
export interface BrowserConfig { sites: Partial<Record<SiteId, BrowserSiteOptions>> }
// @ts-ignore The runtime is shared with both ESM plugin entry points.
export { configFile, readBrowserConfig, optionsForSite } from "../src/browser/config.mjs";
