// src/llm/types.ts — Mame-owned OpenAI chat-completions wire types.

export type ThinkingLevel = "off" | "low" | "medium" | "high";

export type TextPart = { type: "text"; text: string };
export type ImageUrlPart = { type: "image_url"; image_url: { url: string } };
export type ContentPart = TextPart | ImageUrlPart;

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Raw `function.arguments` string from the provider. */
  argumentsRaw: string;
  /** True when JSON.parse of argumentsRaw failed; loop must not execute the tool. */
  argumentsParseError?: boolean;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface LlmTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type LlmToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export interface LlmResponse {
  content: string | null;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
}

export interface LlmRoute {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  label: "openrouter" | "generic";
}

export const GENERIC_BACKEND_REMOVED_ERROR =
  "Direct anthropic/google backends were removed in 0.4.0 — use openrouter/anthropic/... or openrouter/google/..., or set MAME_LLM_BASE_URL / MAME_LLM_API_KEY for any OpenAI-compatible endpoint.";
