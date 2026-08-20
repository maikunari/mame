import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

type Mod = typeof import("../src/ask-human-state.js");

let m: Mod;

beforeEach(async () => {
  vi.resetModules();
  m = await import("../src/ask-human-state.js");
});

afterEach(() => {
  vi.useRealTimers();
});

const base = { taskId: "t1", channel: "discord" as const, channelId: "c1", persona: "mike" };

describe("registerTask / clearTask", () => {
  it("registers a task and exposes it", () => {
    m.registerTask(base);
    const t = m.getActiveTask();
    expect(t?.taskId).toBe("t1");
    expect(t?.pendingQuestion).toBeNull();
    expect(typeof t?.startedAt).toBe("number");
  });

  it("throws when a second task is registered", () => {
    m.registerTask(base);
    expect(() => m.registerTask({ ...base, taskId: "t2" })).toThrow(/already active/);
  });

  it("clearTask with the wrong taskId is a no-op", () => {
    m.registerTask(base);
    m.clearTask("other");
    expect(m.getActiveTask()?.taskId).toBe("t1");
    m.clearTask("t1");
    expect(m.getActiveTask()).toBeNull();
  });

  it("clearTask with no active task does not throw", () => {
    expect(() => m.clearTask("nope")).not.toThrow();
  });
});

describe("askHuman", () => {
  it("rejects when no task is active", async () => {
    await expect(m.askHuman("q?", async () => {})).rejects.toThrow(/no task is active/);
  });

  it("resolves via provideAnswer and reports delivery", async () => {
    m.registerTask(base);
    const deliver = vi.fn(async () => {});
    const p = m.askHuman("What color?", deliver);
    await Promise.resolve();

    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t1" }), "What color?");
    expect(m.hasPendingQuestion("discord", "c1")).toBe(true);

    expect(m.provideAnswer("discord", "c1", "blue")).toBe(true);
    await expect(p).resolves.toBe("blue");
    expect(m.hasPendingQuestion()).toBe(false);
    m.clearTask("t1");
  });

  it("rejects a second concurrent question", async () => {
    m.registerTask(base);
    const p = m.askHuman("first", async () => {});
    await expect(m.askHuman("second", async () => {})).rejects.toThrow(/already has a pending question/);
    m.provideAnswer("discord", "c1", "a");
    await p;
    m.clearTask("t1");
  });

  it("rejects when the deliverer fails", async () => {
    m.registerTask(base);
    const p = m.askHuman("q", async () => {
      throw new Error("discord down");
    });
    await expect(p).rejects.toThrow(/Failed to deliver question to user: discord down/);
    m.clearTask("t1");
  });

  it("rejects on timeout", async () => {
    vi.useFakeTimers();
    m.registerTask(base);
    const p = m.askHuman("q", async () => {}, 1000);
    const assertion = expect(p).rejects.toThrow(/did not respond/);
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(m.hasPendingQuestion()).toBe(false);
    m.clearTask("t1");
  });

  it("clearTask rejects a pending question", async () => {
    m.registerTask(base);
    const p = m.askHuman("q", async () => {});
    const assertion = expect(p).rejects.toThrow(/Child agent exited/);
    m.clearTask("t1");
    await assertion;
    expect(m.getActiveTask()).toBeNull();
  });
});

describe("provideAnswer routing", () => {
  it("returns false when nothing is pending", () => {
    expect(m.provideAnswer("discord", "c1", "hi")).toBe(false);
    m.registerTask(base);
    expect(m.provideAnswer("discord", "c1", "hi")).toBe(false);
    m.clearTask("t1");
  });

  it("returns false on channel mismatch", async () => {
    m.registerTask(base);
    const p = m.askHuman("q", async () => {});
    expect(m.provideAnswer("signal", "c1", "hi")).toBe(false);
    expect(m.hasPendingQuestion("signal")).toBe(false);
    expect(m.provideAnswer("discord", "c1", "ok")).toBe(true);
    await expect(p).resolves.toBe("ok");
    m.clearTask("t1");
  });

  it("returns false on channelId mismatch", async () => {
    m.registerTask(base);
    const p = m.askHuman("q", async () => {});
    expect(m.provideAnswer("discord", "other-channel", "hi")).toBe(false);
    expect(m.hasPendingQuestion("discord", "other-channel")).toBe(false);
    expect(m.provideAnswer("discord", undefined, "ok")).toBe(true);
    await expect(p).resolves.toBe("ok");
    m.clearTask("t1");
  });

  it("round-trips a telegram-pinned pending question", async () => {
    m.registerTask({ taskId: "t1", channel: "telegram", channelId: "4242", persona: "mike" });
    const p = m.askHuman("q", async () => {});
    await Promise.resolve();
    expect(m.hasPendingQuestion("telegram", "4242")).toBe(true);
    expect(m.hasPendingQuestion("telegram", "999")).toBe(false);
    expect(m.hasPendingQuestion("discord", "4242")).toBe(false);
    expect(m.provideAnswer("telegram", "4242", "ship it")).toBe(true);
    await expect(p).resolves.toBe("ship it");
    expect(m.hasPendingQuestion()).toBe(false);
    m.clearTask("t1");
  });
});

describe("askApproval", () => {
  it("resolves with the user's approval and clears the task", async () => {
    let asked: string | null = null;
    m.setQuestionDeliverer(async (_task, q) => {
      asked = q;
      setTimeout(() => m.provideAnswer("discord", "c1", "yes"), 0);
    });
    const answer = await m.askApproval("Run rm -rf?", {
      channel: "discord",
      channelId: "c1",
      personaId: "mike",
    });
    expect(asked).toBe("Run rm -rf?");
    expect(answer).toBe("yes");
    expect(m.getActiveTask()).toBeNull();
  });

  it("passes a denial through and still clears the task", async () => {
    m.setQuestionDeliverer(async () => {
      setTimeout(() => m.provideAnswer("discord", "c1", "no, stop"), 0);
    });
    await expect(
      m.askApproval("ok?", { channel: "discord", channelId: "c1", personaId: "mike" })
    ).resolves.toBe("no, stop");
    expect(m.getActiveTask()).toBeNull();
  });

  it("fails closed with no deliverer registered", async () => {
    await expect(
      m.askApproval("ok?", { channel: "discord", channelId: "c1", personaId: "mike" })
    ).rejects.toThrow(/no question deliverer/);
    expect(m.getActiveTask()).toBeNull();
  });

  it("fails closed on a non-messaging channel", async () => {
    m.setQuestionDeliverer(async () => {});
    await expect(
      m.askApproval("ok?", { channel: "cli", personaId: "mike" })
    ).rejects.toThrow(/messaging channel/);
    await expect(
      m.askApproval("ok?", { channel: "webhook", personaId: "mike" })
    ).rejects.toThrow(/messaging channel/);
    expect(m.getActiveTask()).toBeNull();
  });

  it("accepts telegram as a messaging channel", async () => {
    m.setQuestionDeliverer(async () => {
      setTimeout(() => m.provideAnswer("telegram", "4242", "yes"), 0);
    });
    await expect(
      m.askApproval("ok?", { channel: "telegram", channelId: "4242", personaId: "mike" })
    ).resolves.toBe("yes");
    expect(m.getActiveTask()).toBeNull();
  });

  it("does not reject telegram with the channel-needs-messaging error", async () => {
    await expect(
      m.askApproval("ok?", { channel: "telegram", channelId: "4242", personaId: "mike" })
    ).rejects.toThrow(/no question deliverer/);
    expect(m.getActiveTask()).toBeNull();
  });

  it("fails closed while a coding task holds the single slot", async () => {
    m.setQuestionDeliverer(async () => {});
    m.registerTask(base);
    await expect(
      m.askApproval("ok?", { channel: "discord", channelId: "c1", personaId: "mike" })
    ).rejects.toThrow(/already active/);
    expect(m.getActiveTask()?.taskId).toBe("t1");
    m.clearTask("t1");
  });
});
