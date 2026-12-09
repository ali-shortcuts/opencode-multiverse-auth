/**
 * Shared, wire-agnostic types used by every lane adapter, the lane pool,
 * the model registry and the OpenAI-compatible gateway.
 */

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolDefinition {
  type: "function";
  function: { name: string; description?: string; parameters: unknown };
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  signal?: AbortSignal;
}

export interface UsageInfo {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatResponse {
  id: string;
  model: string;
  content: string;
  reasoning?: string;
  toolCalls?: ToolCall[];
  usage?: UsageInfo;
  finishReason?: string;
}

export interface ChatChunk {
  delta?: string;
  reasoningDelta?: string;
  toolCallDelta?: ToolCall;
  usage?: UsageInfo;
  finishReason?: string;
  done?: boolean;
}

export interface ModelInfo {
  id: string;
  laneId: string;
  displayName?: string;
  contextWindow?: number;
  supportsImages?: boolean;
  supportsToolCalls?: boolean;
  supportsReasoning?: boolean;
  synthetic?: boolean;
  metadata?: Record<string, string>;
}

export interface LaneFeatures {
  stream: boolean;
  images: boolean;
  toolCalls: boolean;
  reasoning: boolean;
}

export interface LaneLastError {
  message: string;
  statusClass: string;
  at: string;
}

export interface HealthReport {
  laneId: string;
  healthy: boolean;
  circuit: string;
  modelCount: number;
  requiresAuth: boolean;
  authConfigured: boolean;
  reason?: string;
  lastError?: LaneLastError;
  checkedAt: string;
}
