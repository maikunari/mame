// src/llm/loop.ts — Owned agent loop: chat → tools → chat until the model stops.

import { childLogger } from "../logger.js";
import { chat } from "./client.js";
import { isTransientError } from "./errors.js";
import type {
  LlmMessage,
  LlmTool,
  LlmToolChoice,
  ThinkingLevel,
} from "./types.js";

const log = childLogger("llm-loop");

export const DEFAULT_MAX_ITERATIONS = 25;

export interface LoopTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (input: Record<string, unknown>) => Promise<unknown>;
}

export interface LoopOptions {
  model: string;
  system: string;
  messages: LlmMessage[];
  tools: LoopTool[];
  thinkingLevel: ThinkingLevel;
  toolChoice?: LlmToolChoice;
  maxIterations?: number;
  maxTokens?: number;
}

export interface LoopResult {
  messages: LlmMessage[];
  text: string;
  toolCallCount: number;
  hitIterationCap: boolean;
}

function lastAssistantText(messages: LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    if (typeof m.content === "string" && m.content.trim()) return m.content.trim();
    if (Array.isArray(m.content)) {
      const joined = m.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (joined) return joined;
    }
  }
  return "";
}

function toLlmTools(tools: LoopTool[]): LlmTool[] {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

export async function runAgentLoop(opts: LoopOptions): Promise<LoopResult> {
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const messages: LlmMessage[] = [...opts.messages];
  const toolsByName = new Map(opts.tools.map((t) => [t.name, t]));
  const llmTools = toLlmTools(opts.tools);
  let toolCallCount = 0;
  let hitIterationCap = false;
  let lastText = "";

  for (let i = 0; i < maxIterations; i++) {
    const response = await chat({
      model: opts.model,
      system: opts.system,
      messages,
      tools: llmTools.length > 0 ? llmTools : undefined,
      // toolChoice only on the first iteration — forcing it every turn would loop forever.
      toolChoice: i === 0 ? opts.toolChoice : undefined,
      thinkingLevel: opts.thinkingLevel,
      maxTokens: opts.maxTokens,
    });

    lastText = (response.content ?? "").trim();

    if (response.toolCalls.length === 0) {
      messages.push({
        role: "assistant",
        // OpenAI requires non-null content when tool_calls is absent.
        content: response.content ?? "",
      });
      return {
        messages,
        text: lastText,
        toolCallCount,
        hitIterationCap: false,
      };
    }

    const assistantToolCalls = response.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function" as const,
      function: {
        name: tc.name,
        arguments: tc.argumentsRaw,
      },
    }));
    messages.push({
      role: "assistant",
      content: response.content,
      tool_calls: assistantToolCalls,
    });

    for (const tc of response.toolCalls) {
      toolCallCount++;
      if (tc.argumentsParseError) {
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: `Malformed tool arguments for ${tc.name}: ${tc.argumentsRaw}`,
            retriesExhausted: false,
          }),
        });
        continue;
      }

      const tool = toolsByName.get(tc.name);
      if (!tool) {
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: `Unknown tool: ${tc.name}` }),
        });
        continue;
      }

      try {
        const result = await tool.execute(tc.arguments);
        const content = typeof result === "string" ? result : JSON.stringify(result);
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content,
        });
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        log.error({ tool: tc.name, err: errMsg }, "tool execution failed");
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: errMsg,
            retriesExhausted: isTransientError(error),
          }),
        });
      }
    }
  }

  hitIterationCap = true;
  log.warn(
    { maxIterations, toolCallCount, model: opts.model },
    "agent loop hit iteration cap"
  );
  const capNote = `[Agent stopped: iteration cap of ${maxIterations} reached.]`;
  const text = [lastText, capNote].filter(Boolean).join("\n\n");
  messages.push({ role: "assistant", content: text });

  return { messages, text, toolCallCount, hitIterationCap };
}
