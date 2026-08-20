// src/agent.ts — The agent loop, running on the in-repo LLM client.
//
// Conversation buffer stores LlmMessage[] keyed persona:channel:project
// (max 20). A fresh runAgentLoop per think() so tool closures see the
// current Turn and the system prompt reflects freshly recalled memories.

import { recall } from "./memory.js";
import { buildSystemPrompt } from "./prompt.js";
import { loadSoul, loadConfig } from "./config.js";
import { getLoopTools } from "./tools/index.js";
import { runAgentLoop } from "./llm/loop.js";
import type { ContentPart, LlmMessage, ThinkingLevel } from "./llm/types.js";
import { childLogger } from "./logger.js";

const log = childLogger("agent");

export type { ThinkingLevel };

export interface Turn {
  message: string;
  imageUrls?: string[];
  channel: "discord" | "line" | "signal" | "telegram" | "email" | "webhook" | "cli" | "heartbeat";
  /**
   * Channel-specific identifier for the conversation this turn came from
   * (Discord channel ID, Signal sender number). Used to pin ask-human
   * questions and approval prompts to the exact conversation. Absent for
   * channels that don't carry one (heartbeat, webhook, cli).
   */
  channelId?: string;
  project?: string;
  personaId: string;
  soulFile: string;
  model: string;
  tools: string[];
  thinkingLevel?: ThinkingLevel;
}

// Conversation buffer keyed by personaId:channel:project — last ~20 messages
// per channel.
const conversationBuffer = new Map<string, LlmMessage[]>();
export const MAX_BUFFER_SIZE = 20;

function getBufferKey(turn: Turn): string {
  return `${turn.personaId}:${turn.channel}:${turn.project || "global"}`;
}

function getHistory(turn: Turn): LlmMessage[] {
  return conversationBuffer.get(getBufferKey(turn)) || [];
}

/**
 * Keep the last MAX_BUFFER_SIZE messages, then drop a leading partial
 * assistant-tool_calls / tool-results pair so the buffer never starts
 * with `role:"tool"` (or a dangling `tool_calls` assistant). Providers
 * reject that shape with 400, and think() never calls setHistory on
 * that error, so a bad trim would stick until a later slice landed clean.
 */
export function trimConversationHistory(messages: LlmMessage[]): LlmMessage[] {
  let trimmed = messages.length > MAX_BUFFER_SIZE
    ? messages.slice(-MAX_BUFFER_SIZE)
    : messages.slice();
  while (trimmed.length > 0) {
    const first = trimmed[0];
    if (first.role === "tool") {
      trimmed = trimmed.slice(1);
      continue;
    }
    if (first.role === "assistant" && first.tool_calls && first.tool_calls.length > 0) {
      trimmed = trimmed.slice(1);
      continue;
    }
    break;
  }
  return trimmed;
}

function setHistory(turn: Turn, messages: LlmMessage[]): void {
  conversationBuffer.set(getBufferKey(turn), trimConversationHistory(messages));
}

/**
 * Returns a snapshot of all active conversation buffers.
 * Used by the graceful shutdown handler to persist context to memory.
 */
export function getActiveConversations(): Map<string, LlmMessage[]> {
  return conversationBuffer;
}

async function loadProjectContext(project: string): Promise<string> {
  return `Project: ${project}`;
}

export async function think(turn: Turn): Promise<string> {
  try {
    const memories = await recall(turn.message, turn.project);

    const projectContext = turn.project
      ? await loadProjectContext(turn.project)
      : undefined;

    const soul = loadSoul(turn.soulFile);
    const timezone = loadConfig().timezone;
    const systemPrompt = buildSystemPrompt({
      soul,
      memories,
      projectContext,
      timezone,
      modelId: turn.model,
      personaName: turn.personaId,
    });

    const tools = getLoopTools(turn.tools, turn);

    // Heartbeat firings bypass the buffer entirely — they're independent
    // scheduled tasks that should never share message history (unrelated
    // tool_call/tool_result sequences adjacent in the transcript used to
    // 400 Gemini-via-pi; keep the bypass).
    const useBuffer = turn.channel !== "heartbeat";
    const history = useBuffer ? getHistory(turn) : [];

    // No catalog means no per-model reasoning flag. Resolution:
    // turn override (gateway copies persona.thinkingLevel) > "off".
    // Reasoning-mandatory models now need an explicit thinkingLevel on the persona.
    const thinkingLevel: ThinkingLevel = turn.thinkingLevel ?? "off";

    let userContent: string | ContentPart[] = turn.message;
    if (turn.imageUrls && turn.imageUrls.length > 0) {
      const parts: ContentPart[] = [{ type: "text", text: turn.message }];
      for (const url of turn.imageUrls) {
        parts.push({ type: "image_url", image_url: { url } });
      }
      userContent = parts;
    }

    const messages: LlmMessage[] = [
      ...history,
      { role: "user", content: userContent },
    ];

    const result = await runAgentLoop({
      model: turn.model,
      system: systemPrompt,
      messages,
      tools,
      thinkingLevel,
    });

    if (useBuffer) {
      setHistory(turn, result.messages);
    }

    return result.text || "I processed your request but had no text response.";
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    log.error({ err: errMsg, channel: turn.channel, persona: turn.personaId }, "think() error");
    return `Something went wrong while processing your message. Error: ${errMsg}`;
  }
}
