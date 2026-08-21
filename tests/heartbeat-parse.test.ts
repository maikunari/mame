import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmResponse } from "../src/llm/types.js";
import { chat } from "../src/llm/client.js";
import { LlmError } from "../src/llm/errors.js";
import { parseScheduleWithModel } from "../src/heartbeat.js";

vi.mock("../src/llm/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/llm/client.js")>();
  return { ...actual, chat: vi.fn() };
});

const chatMock = vi.mocked(chat);

function toolCall(args: unknown): LlmResponse {
  return {
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "call_sched",
        name: "submit_schedule",
        arguments: args as Record<string, unknown>,
        argumentsRaw: JSON.stringify(args),
      },
    ],
  };
}

const markdown = `
## Every morning at 7:30 — DAILY REPORT
- Weather for Kamakura

## Every evening at 18:30 — DAILY REPORT
- Tomorrow's weather
`;

describe("parseScheduleWithModel", () => {
  beforeEach(() => {
    chatMock.mockReset();
  });

  it("returns two HeartbeatEntry values and coerces empty project to null", async () => {
    chatMock
      .mockResolvedValueOnce(
        toolCall({
          entries: [
            { cron: "30 7 * * *", prompt: "Morning brief", project: "alpha" },
            { cron: "30 18 * * *", prompt: "Evening brief", project: "" },
          ],
        })
      )
      .mockResolvedValueOnce({ content: "ok", toolCalls: [], finishReason: "stop" });

    const entries = await parseScheduleWithModel("openrouter/x-ai/grok-4.5", markdown);
    expect(entries).toEqual([
      { cron: "30 7 * * *", prompt: "Morning brief", project: "alpha" },
      { cron: "30 18 * * *", prompt: "Evening brief", project: null },
    ]);
    expect(chatMock.mock.calls[0][0].toolChoice).toEqual({
      type: "function",
      function: { name: "submit_schedule" },
    });
  });

  it("returns [] and logs when the model returns text without calling the tool", async () => {
    chatMock.mockResolvedValueOnce({
      content: "here is a schedule in prose",
      toolCalls: [],
      finishReason: "stop",
    });

    const entries = await parseScheduleWithModel("openrouter/x-ai/grok-4.5", markdown);
    expect(entries).toEqual([]);
  });

  it("returns [] on a provider error", async () => {
    chatMock.mockRejectedValueOnce(new LlmError("model not found", 400));
    const entries = await parseScheduleWithModel("openrouter/x-ai/grok-4.5", markdown);
    expect(entries).toEqual([]);
  });

  it("keeps the first captured schedule when a second submit_schedule call is empty", async () => {
    chatMock
      .mockResolvedValueOnce(
        toolCall({
          entries: [
            { cron: "30 7 * * *", prompt: "Morning brief", project: "alpha" },
          ],
        })
      )
      .mockResolvedValueOnce(
        toolCall({
          entries: [],
        })
      );

    const entries = await parseScheduleWithModel("openrouter/x-ai/grok-4.5", markdown);
    expect(entries).toEqual([
      { cron: "30 7 * * *", prompt: "Morning brief", project: "alpha" },
    ]);
    expect(chatMock).toHaveBeenCalledTimes(2);
  });

  it("returns [] on malformed entries", async () => {
    chatMock
      .mockResolvedValueOnce(
        toolCall({
          entries: [{ cron: 123, prompt: "nope" }],
        })
      )
      .mockResolvedValueOnce({ content: "ok", toolCalls: [], finishReason: "stop" });

    const entries = await parseScheduleWithModel("openrouter/x-ai/grok-4.5", markdown);
    expect(entries).toEqual([]);
  });
});
