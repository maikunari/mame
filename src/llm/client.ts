// src/llm/client.ts — OpenAI-compatible chat-completions client.
//
// No model catalog: whatever id the persona names is sent to the provider.
// Unknown models surface the provider's error verbatim.

import pRetry from "p-retry";
import { childLogger } from "../logger.js";
import {
  LlmError,
  isTransientError,
  parseRetryAfterMs,
  sanitizeErrorBody,
} from "./errors.js";
import type {
  LlmMessage,
  LlmResponse,
  LlmRoute,
  LlmTool,
  LlmToolCall,
  LlmToolChoice,
  ThinkingLevel,
} from "./types.js";
import { GENERIC_BACKEND_REMOVED_ERROR } from "./types.js";

const log = childLogger("llm");

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_PREFIX = "openrouter/";

export interface ChatOptions {
  model: string;
  system: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  toolChoice?: LlmToolChoice;
  thinkingLevel?: ThinkingLevel;
  maxTokens?: number;
}

export function parseModelString(model: string): {
  backend: "openrouter" | "generic";
  modelId: string;
} {
  if (model.startsWith(OPENROUTER_PREFIX)) {
    return { backend: "openrouter", modelId: model.slice(OPENROUTER_PREFIX.length) };
  }
  return { backend: "generic", modelId: model };
}

export function resolveRoute(model: string): LlmRoute {
  const parsed = parseModelString(model);
  if (parsed.backend === "openrouter") {
    const apiKey = process.env.OPENROUTER_API_KEY ?? "";
    if (!apiKey) {
      throw new LlmError(
        "OPENROUTER_API_KEY is not set. Add it to the vault or environment."
      );
    }
    return {
      baseUrl: OPENROUTER_BASE_URL,
      apiKey,
      modelId: parsed.modelId,
      label: "openrouter",
    };
  }

  const baseUrl = (process.env.MAME_LLM_BASE_URL ?? "").replace(/\/$/, "");
  if (!baseUrl) {
    throw new LlmError(GENERIC_BACKEND_REMOVED_ERROR);
  }
  return {
    baseUrl,
    apiKey: process.env.MAME_LLM_API_KEY ?? "",
    modelId: parsed.modelId,
    label: "generic",
  };
}

function parseToolCallArguments(raw: string): {
  arguments: Record<string, unknown>;
  argumentsParseError?: boolean;
} {
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { arguments: parsed as Record<string, unknown> };
    }
    // Non-object JSON (array, string, number) — keep raw, don't execute.
    return { arguments: {}, argumentsParseError: true };
  } catch {
    return { arguments: {}, argumentsParseError: true };
  }
}

function parseResponse(json: unknown): LlmResponse {
  const obj = json as {
    choices?: Array<{
      finish_reason?: string | null;
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
  };
  const choice = obj?.choices?.[0];
  if (!choice) {
    throw new LlmError("LLM response missing choices[0]");
  }
  const message = choice.message ?? {};
  const toolCalls: LlmToolCall[] = [];
  for (const tc of message.tool_calls ?? []) {
    const raw = tc.function?.arguments ?? "{}";
    const parsed = parseToolCallArguments(raw);
    toolCalls.push({
      id: tc.id ?? "",
      name: tc.function?.name ?? "",
      arguments: parsed.arguments,
      argumentsRaw: raw,
      argumentsParseError: parsed.argumentsParseError,
    });
  }
  const content = message.content ?? null;
  return {
    content: typeof content === "string" ? content : content === null ? null : String(content),
    toolCalls,
    finishReason: choice.finish_reason ?? null,
  };
}

export async function chat(opts: ChatOptions): Promise<LlmResponse> {
  const route = resolveRoute(opts.model);
  const url = `${route.baseUrl}/chat/completions`;

  const messages: LlmMessage[] = [
    { role: "system", content: opts.system },
    ...opts.messages,
  ];

  const body: Record<string, unknown> = {
    model: route.modelId,
    messages,
  };
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools;
  }
  if (opts.toolChoice !== undefined) {
    body.tool_choice = opts.toolChoice;
  }
  if (opts.maxTokens !== undefined) {
    body.max_tokens = opts.maxTokens;
  }
  // OpenRouter: {"reasoning": {"effort": "low"|"medium"|"high"}}. "off" omits it.
  // Generic OpenAI-compatible endpoints get the same field; they ignore or reject it.
  if (opts.thinkingLevel && opts.thinkingLevel !== "off") {
    body.reasoning = { effort: opts.thinkingLevel };
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (route.apiKey) {
    headers.Authorization = `Bearer ${route.apiKey}`;
  }
  if (route.label === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/mame";
    headers["X-Title"] = "Mame";
  }

  const response = await pRetry(
    async () => {
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
      } catch (err) {
        // Network failures are transient.
        const msg = err instanceof Error ? err.message : String(err);
        throw new LlmError(`LLM network error: ${msg}`);
      }

      if (res.ok) return res;

      const rawBody = await res.text();
      const cleaned = sanitizeErrorBody(rawBody) || `HTTP ${res.status}`;
      const retryAfterMs =
        res.status === 429 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined;
      throw new LlmError(cleaned, res.status, retryAfterMs);
    },
    {
      retries: 2,
      minTimeout: 1000,
      factor: 2,
      shouldRetry: ({ error }) => isTransientError(error),
      onFailedAttempt: async ({ error, attemptNumber, retriesLeft }) => {
        if (!isTransientError(error) || retriesLeft <= 0) return;
        const llmErr = error instanceof LlmError ? error : undefined;
        log.warn(
          {
            attemptNumber,
            retriesLeft,
            status: llmErr?.status,
            err: error.message,
          },
          "LLM request transient error, retrying"
        );
        const wait = llmErr?.retryAfterMs;
        if (wait !== undefined && wait < 60_000) {
          await new Promise((r) => setTimeout(r, wait));
        }
      },
    }
  );

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new LlmError("LLM response was not valid JSON");
  }
  return parseResponse(json);
}

export { GENERIC_BACKEND_REMOVED_ERROR };
