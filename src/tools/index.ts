// src/tools/index.ts — Tool registry + loop-facing executor.
//
// One surface: registerTool / loadTools populate a map; getLoopTools() wraps
// each enabled handler as a LoopTool (approval gate once, then p-retry).

import pRetry, { AbortError } from "p-retry";
import type { Turn } from "../agent.js";
import { askApproval } from "../ask-human-state.js";
import { isTransientToolError } from "../llm/errors.js";
import type { LoopTool } from "../llm/loop.js";

export { isTransientToolError as isTransientError };

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolContext {
  turn: Turn;
}

interface ToolHandler {
  definition: ToolDefinition;
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
  requiresApproval?: boolean;
}

// Tool registry — populated by loadTools()
const tools = new Map<string, ToolHandler>();

export function registerTool(handler: ToolHandler): void {
  tools.set(handler.definition.name, handler);
}

// Lazy tool loading — must be called once before using tools
let toolsLoaded = false;
export async function loadTools(): Promise<void> {
  if (toolsLoaded) return;
  toolsLoaded = true;
  await import("./browser.js");
  await import("./web.js");
  await import("./github.js");
  await import("./email.js");
  await import("./claude-code.js");
  await import("./memory-tool.js");
  await import("./report.js");
  await import("./self-modify.js");
  await import("./self-config.js");
  await import("./bash.js");
  await import("./x.js");
}

// ---------------------------------------------------------------------------
// Approval gate — enforcement for ToolHandler.requiresApproval.
//
// Flagged tools (bash, self_modify) must not run until the human says so.
// The confirmation goes out over the same ask-human plumbing the MCP
// ask_human tool uses, so the user answers by replying in the channel
// they're already talking in. Anything other than a clear yes — a denial,
// a timeout, an undeliverable channel — fails closed.
// ---------------------------------------------------------------------------

const AFFIRMATIVE_RE = /^(y|yes|approve|approved|ok|okay|do it|go ahead)/i;

/**
 * Throws with a model-readable message when the user doesn't approve.
 * Returns normally (and immediately) for tools that aren't flagged.
 */
async function enforceApproval(
  handler: ToolHandler,
  input: Record<string, unknown>,
  turn: Turn
): Promise<void> {
  if (!handler.requiresApproval) return;

  const name = handler.definition.name;
  // Show the user what they're approving. Truncated — some tool inputs
  // (self_modify patches) are far too long for a chat message.
  const preview = JSON.stringify(input).slice(0, 800);
  const question =
    `⚠️ **Approval needed** to run \`${name}\`:\n\n\`\`\`json\n${preview}\n\`\`\`\n\n` +
    `Reply **yes** to approve, anything else to deny.`;

  let answer: string;
  try {
    answer = await askApproval(question, turn);
  } catch (err) {
    // Undeliverable, timed out, or blocked by an active task.
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[tools] ${name} approval unavailable: ${msg}`);
    throw new Error(`user did not approve ${name}: ${msg}`);
  }

  if (!AFFIRMATIVE_RE.test(answer.trim())) {
    console.warn(`[tools] ${name} denied by user`);
    throw new Error(`user did not approve ${name}. They said: "${answer.trim()}"`);
  }
}

export function getLoopTools(enabledTools: string[], turn: Turn): LoopTool[] {
  return Array.from(tools.values())
    .filter((t) => enabledTools.includes(t.definition.name))
    .map((handler) => toolHandlerToLoopTool(handler, turn));
}

function toolHandlerToLoopTool(handler: ToolHandler, turn: Turn): LoopTool {
  return {
    name: handler.definition.name,
    description: handler.definition.description,
    parameters: handler.definition.input_schema,
    execute: async (params: Record<string, unknown>): Promise<unknown> => {
      const input = params ?? {};
      try {
        // Approval gate runs once, before the retry loop — a transient
        // failure shouldn't re-prompt the user.
        await enforceApproval(handler, input, turn);
        const result = await pRetry(
          async () => {
            try {
              return await handler.execute(input, { turn });
            } catch (err) {
              if (!isTransientToolError(err)) {
                throw new AbortError(err instanceof Error ? err.message : String(err));
              }
              throw err;
            }
          },
          {
            retries: 2,
            minTimeout: 1000,
            factor: 2,
            onFailedAttempt: ({ error, attemptNumber, retriesLeft }) => {
              console.warn(
                `[tools] ${handler.definition.name} transient error, attempt ${attemptNumber}, ${retriesLeft} retries left: ${error.message}`
              );
            },
          }
        );
        return JSON.stringify(result);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error(`[tools] ${handler.definition.name} failed: ${errMsg}`);
        throw new Error(errMsg);
      }
    },
  };
}
