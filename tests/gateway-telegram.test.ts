import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

let home: string;
let telegramRetryAfterSeconds: (data: {
  error_code?: number;
  parameters?: { retry_after?: number };
}) => number | null;
let isTelegramPrivateChatId: (chatId: string) => boolean;
let sendTelegramWithRetry: (
  send: () => Promise<{
    ok: boolean;
    result?: unknown;
    description?: string;
    error_code?: number;
    parameters?: { retry_after?: number };
  }>,
  sleep?: (ms: number) => Promise<void>
) => Promise<{
  ok: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}>;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mame-tg-"));
  process.env.MAME_HOME = home;
  ({ telegramRetryAfterSeconds, isTelegramPrivateChatId, sendTelegramWithRetry } = await import(
    "../src/gateway.js"
  ));
});

afterAll(() => {
  delete process.env.MAME_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("telegramRetryAfterSeconds", () => {
  it("returns null when the response is not a 429", () => {
    expect(telegramRetryAfterSeconds({ error_code: 400 })).toBeNull();
    expect(telegramRetryAfterSeconds({})).toBeNull();
  });

  it("reads retry_after and caps at 60s", () => {
    expect(telegramRetryAfterSeconds({ error_code: 429, parameters: { retry_after: 3 } })).toBe(3);
    expect(telegramRetryAfterSeconds({ error_code: 429, parameters: { retry_after: 90 } })).toBe(60);
  });

  it("falls back to 1s when retry_after is missing", () => {
    expect(telegramRetryAfterSeconds({ error_code: 429 })).toBe(1);
  });
});

describe("isTelegramPrivateChatId", () => {
  it("accepts positive numeric ids", () => {
    expect(isTelegramPrivateChatId("123456789")).toBe(true);
    expect(isTelegramPrivateChatId("1")).toBe(true);
  });

  it("rejects group/channel (negative) and junk", () => {
    expect(isTelegramPrivateChatId("-1001234567890")).toBe(false);
    expect(isTelegramPrivateChatId("-42")).toBe(false);
    expect(isTelegramPrivateChatId("0")).toBe(false);
    expect(isTelegramPrivateChatId("abc")).toBe(false);
    expect(isTelegramPrivateChatId("")).toBe(false);
  });
});

describe("sendTelegramWithRetry", () => {
  it("does not retry a successful send", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } });
    const sleep = vi.fn();
    const out = await sendTelegramWithRetry(send, sleep);
    expect(out.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("sleeps retry_after then retries a 429 once", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error_code: 429, parameters: { retry_after: 2 } })
      .mockResolvedValueOnce({ ok: true, result: { message_id: 2 } });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const out = await sendTelegramWithRetry(send, sleep);
    expect(out.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("does not retry non-429 failures", async () => {
    const send = vi.fn().mockResolvedValue({ ok: false, error_code: 400, description: "bad" });
    const sleep = vi.fn();
    const out = await sendTelegramWithRetry(send, sleep);
    expect(out.ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
