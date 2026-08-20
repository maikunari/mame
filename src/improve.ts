// src/improve.ts — Skill extraction (~30 lines per spec)
// After complex multi-tool tasks (5+ tool calls), the agent reflects

import { remember } from "./memory.js";
import { chat } from "./llm/client.js";
import type { LlmMessage } from "./llm/types.js";

export async function maybeExtractSkill(
  conversation: LlmMessage[],
  toolCallCount: number,
  model: string
): Promise<void> {
  if (toolCallCount < 5) return; // Only for complex tasks

  try {
    const response = await chat({
      model,
      system: "You extract reusable skills from task executions.",
      messages: [{
        role: "user",
        content: `Review this task execution. If you solved something non-trivial
that might come up again, write a concise skill document.

If this was routine and not worth documenting, reply SKIP.

Conversation:
${JSON.stringify(conversation.slice(-20))}

Format if documenting:
## [Skill Name]
**When to use:** [trigger conditions]
**Steps:** [what to do]
**Gotchas:** [things that tripped you up]`,
      }],
      maxTokens: 1000,
    });

    const text = response.content ?? "";

    if (text.trim() === "SKIP" || text.trim().length < 20) return;

    await remember(text, undefined, "skill", 0.9);
    console.log("[improve] Extracted skill from complex task");
  } catch (error) {
    console.error(`[improve] Skill extraction failed: ${error}`);
  }
}
