import { describe, expect, it } from "vitest";
import { MAX_BUFFER_SIZE, trimConversationHistory } from "../src/agent.js";
import type { LlmMessage } from "../src/llm/types.js";

function user(text: string): LlmMessage {
  return { role: "user", content: text };
}

function assistant(text: string): LlmMessage {
  return { role: "assistant", content: text };
}

function assistantWithTools(id: string, name = "echo"): LlmMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id,
        type: "function",
        function: { name, arguments: "{}" },
      },
    ],
  };
}

function toolResult(id: string, content = "ok"): LlmMessage {
  return { role: "tool", tool_call_id: id, content };
}

describe("trimConversationHistory", () => {
  it("leaves a short transcript unchanged", () => {
    const messages = [user("hi"), assistant("hello")];
    expect(trimConversationHistory(messages)).toEqual(messages);
  });

  it("drops a leading role:tool leftover when a >20-message transcript is cut mid-pair", () => {
    const messages: LlmMessage[] = [
      user("old"),
      assistantWithTools("c1"),
      toolResult("c1"),
    ];
    // 19 more users → length 22; slice(-20) starts on the leftover tool result.
    for (let i = 0; i < MAX_BUFFER_SIZE - 1; i++) {
      messages.push(user(`u${i}`));
    }
    expect(messages.length).toBe(MAX_BUFFER_SIZE + 2);
    const trimmed = trimConversationHistory(messages);
    expect(trimmed[0]?.role).not.toBe("tool");
    expect(trimmed[0]).toEqual(user("u0"));
    expect(trimmed.length).toBe(MAX_BUFFER_SIZE - 1);
  });

  it("walks past a leading assistant tool_calls message to the next user/plain turn", () => {
    const messages: LlmMessage[] = [
      user("old"),
      assistantWithTools("c1"),
      toolResult("c1"),
    ];
    // 18 more users → length 21; slice(-20) starts on assistant+tool_calls.
    for (let i = 0; i < MAX_BUFFER_SIZE - 2; i++) {
      messages.push(user(`u${i}`));
    }
    const trimmed = trimConversationHistory(messages);
    expect(trimmed[0]?.role).not.toBe("tool");
    expect(trimmed[0]).toEqual(user("u0"));
  });
});
