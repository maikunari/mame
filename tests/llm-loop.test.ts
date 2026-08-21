import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmResponse } from "../src/llm/types.js";
import { chat } from "../src/llm/client.js";
import { DEFAULT_MAX_ITERATIONS, runAgentLoop, type LoopTool } from "../src/llm/loop.js";

vi.mock("../src/llm/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/llm/client.js")>();
  return { ...actual, chat: vi.fn() };
});

const chatMock = vi.mocked(chat);

function textResponse(content: string): LlmResponse {
  return { content, toolCalls: [], finishReason: "stop" };
}

function toolResponse(
  name: string,
  args: Record<string, unknown>,
  id = "call_1"
): LlmResponse {
  return {
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id,
        name,
        arguments: args,
        argumentsRaw: JSON.stringify(args),
      },
    ],
  };
}

const echoTool = (execute: LoopTool["execute"]): LoopTool => ({
  name: "echo",
  description: "echo",
  parameters: { type: "object", properties: { x: { type: "string" } } },
  execute,
});

describe("runAgentLoop", () => {
  beforeEach(() => {
    chatMock.mockReset();
  });

  it("executes tool_calls then stops when the model returns text", async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    chatMock
      .mockResolvedValueOnce(toolResponse("echo", { x: "hi" }))
      .mockResolvedValueOnce(textResponse("done"));

    const result = await runAgentLoop({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [echoTool(execute)],
      thinkingLevel: "off",
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith({ x: "hi" });
    expect(result.text).toBe("done");
    expect(result.toolCallCount).toBe(1);
    expect(result.hitIterationCap).toBe(false);
    expect(result.messages.some((m) => m.role === "tool")).toBe(true);
    expect(chatMock).toHaveBeenCalledTimes(2);
  });

  it("turns a throwing execute() into an error tool result and continues", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("boom"));
    chatMock
      .mockResolvedValueOnce(toolResponse("echo", { x: "1" }))
      .mockResolvedValueOnce(textResponse("recovered"));

    const result = await runAgentLoop({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [echoTool(execute)],
      thinkingLevel: "off",
    });

    expect(result.text).toBe("recovered");
    const toolMsg = result.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("boom");
    expect(String(toolMsg?.content)).toContain('"retriesExhausted"');
  });

  it("stops at 25 iterations when the model always tool-calls", async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    chatMock.mockResolvedValue(toolResponse("echo", { x: "loop" }));

    const result = await runAgentLoop({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [echoTool(execute)],
      thinkingLevel: "off",
    });

    expect(chatMock).toHaveBeenCalledTimes(DEFAULT_MAX_ITERATIONS);
    expect(result.hitIterationCap).toBe(true);
    expect(result.toolCallCount).toBe(DEFAULT_MAX_ITERATIONS);
    expect(result.text).toMatch(/iteration cap of 25/);
  });

  it("stores empty-string assistant content instead of null when there are no tool calls", async () => {
    chatMock.mockResolvedValueOnce({
      content: null,
      toolCalls: [],
      finishReason: "stop",
    });

    const result = await runAgentLoop({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [],
      thinkingLevel: "off",
    });

    const last = result.messages[result.messages.length - 1];
    expect(last).toEqual({ role: "assistant", content: "" });
  });

  it("does not mark a TypeError from execute as retriesExhausted", async () => {
    const execute = vi.fn().mockRejectedValue(new TypeError("cannot read properties of undefined"));
    chatMock
      .mockResolvedValueOnce(toolResponse("echo", { x: "1" }))
      .mockResolvedValueOnce(textResponse("recovered"));

    const result = await runAgentLoop({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [echoTool(execute)],
      thinkingLevel: "off",
    });

    const toolMsg = result.messages.find((m) => m.role === "tool");
    expect(String(toolMsg?.content)).toContain('"retriesExhausted":false');
  });

  it("applies toolChoice on the first request only", async () => {
    const execute = vi.fn().mockResolvedValue({ captured: true });
    chatMock
      .mockResolvedValueOnce(
        toolResponse("submit_schedule", { entries: [] }, "call_sched")
      )
      .mockResolvedValueOnce(textResponse("ok"));

    const submit: LoopTool = {
      name: "submit_schedule",
      description: "submit",
      parameters: { type: "object" },
      execute,
    };

    const toolChoice = { type: "function" as const, function: { name: "submit_schedule" } };
    await runAgentLoop({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "parse" }],
      tools: [submit],
      thinkingLevel: "off",
      toolChoice,
    });

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chatMock.mock.calls[0][0].toolChoice).toEqual(toolChoice);
    expect(chatMock.mock.calls[1][0].toolChoice).toBeUndefined();
  });
});
