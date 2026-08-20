import { beforeEach, describe, expect, it, vi } from "vitest";
import { askApproval } from "../src/ask-human-state.js";
import type { Turn } from "../src/agent.js";
import { getLoopTools, registerTool } from "../src/tools/index.js";

vi.mock("../src/ask-human-state.js", () => ({
  askApproval: vi.fn(),
}));

const askApprovalMock = vi.mocked(askApproval);

const turn: Turn = {
  message: "please run it",
  channel: "discord",
  channelId: "c1",
  personaId: "Mame",
  soulFile: "SOUL.md",
  model: "openrouter/x-ai/grok-4.5",
  tools: ["test_flagged"],
};

function findTool(name: string) {
  const tools = getLoopTools([name], turn);
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`test tool ${name} not registered`);
  return tool;
}

describe("requiresApproval gate via getLoopTools", () => {
  beforeEach(() => {
    askApprovalMock.mockReset();
  });

  it("flagged tool + yes executes once", async () => {
    const execute = vi.fn().mockResolvedValue({ ran: true });
    registerTool({
      requiresApproval: true,
      definition: {
        name: "test_flagged_yes",
        description: "flagged",
        input_schema: { type: "object", properties: {} },
      },
      execute,
    });
    askApprovalMock.mockResolvedValue("yes");

    const tool = findTool("test_flagged_yes");
    const result = await tool.execute({});
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toBe(JSON.stringify({ ran: true }));
    expect(askApprovalMock).toHaveBeenCalledOnce();
  });

  it("flagged tool + no never executes and names the user's words", async () => {
    const execute = vi.fn().mockResolvedValue({ ran: true });
    registerTool({
      requiresApproval: true,
      definition: {
        name: "test_flagged_no",
        description: "flagged",
        input_schema: { type: "object", properties: {} },
      },
      execute,
    });
    askApprovalMock.mockResolvedValue("nope, don't");

    const tool = findTool("test_flagged_no");
    await expect(tool.execute({})).rejects.toThrow(/nope, don't/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("askApproval throwing fails closed", async () => {
    const execute = vi.fn().mockResolvedValue({ ran: true });
    registerTool({
      requiresApproval: true,
      definition: {
        name: "test_flagged_throw",
        description: "flagged",
        input_schema: { type: "object", properties: {} },
      },
      execute,
    });
    askApprovalMock.mockRejectedValue(new Error("timed out"));

    const tool = findTool("test_flagged_throw");
    await expect(tool.execute({})).rejects.toThrow(/user did not approve test_flagged_throw: timed out/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("asks approval exactly once even when execute fails transiently and retries", async () => {
    const execute = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }))
      .mockResolvedValueOnce({ ran: true });
    registerTool({
      requiresApproval: true,
      definition: {
        name: "test_flagged_retry",
        description: "flagged",
        input_schema: { type: "object", properties: {} },
      },
      execute,
    });
    askApprovalMock.mockResolvedValue("approve");

    const tool = findTool("test_flagged_retry");
    const result = await tool.execute({ cmd: "ls" });
    expect(result).toBe(JSON.stringify({ ran: true }));
    expect(askApprovalMock).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("does not retry HTTP 500 from an approved tool", async () => {
    const execute = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("upstream 500"), { status: 500 }));
    registerTool({
      requiresApproval: true,
      definition: {
        name: "test_flagged_500",
        description: "flagged",
        input_schema: { type: "object", properties: {} },
      },
      execute,
    });
    askApprovalMock.mockResolvedValue("yes");

    const tool = findTool("test_flagged_500");
    await expect(tool.execute({})).rejects.toThrow(/upstream 500/);
    expect(askApprovalMock).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });
});
