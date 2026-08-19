import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

let home: string;
let splitMessage: (text: string, maxLen: number) => string[];

beforeAll(async () => {
  // gateway.ts transitively imports memory.ts, which opens a SQLite DB at
  // MAME_HOME on import — point it at a temp dir before importing.
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mame-gw-"));
  process.env.MAME_HOME = home;
  ({ splitMessage } = await import("../src/gateway.js"));
});

afterAll(() => {
  delete process.env.MAME_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

function check(text: string, maxLen: number) {
  const chunks = splitMessage(text, maxLen);
  expect(chunks.join("")).toBe(text);
  for (const c of chunks) expect(c.length).toBeLessThanOrEqual(maxLen);
  return chunks;
}

describe("splitMessage", () => {
  it("returns the input untouched when it fits", () => {
    expect(splitMessage("hello", 2000)).toEqual(["hello"]);
    expect(splitMessage("", 10)).toEqual([""]);
    const exact = "x".repeat(50);
    expect(splitMessage(exact, 50)).toEqual([exact]);
  });

  it("preserves content when rejoined and respects maxLen", () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i} of some text`).join("\n");
    const chunks = check(text, 100);
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("prefers a newline break in the last 20% of a chunk", () => {
    // 60 chars, then a newline at index 60, then more.
    const text = "a".repeat(60) + "\n" + "b".repeat(60);
    const chunks = check(text, 70);
    expect(chunks[0]).toBe("a".repeat(60) + "\n");
    expect(chunks[1]).toBe("b".repeat(60));
  });

  it("falls back to a space break when there is no newline", () => {
    const text = "a".repeat(60) + " " + "b".repeat(60);
    const chunks = check(text, 70);
    expect(chunks[0]).toBe("a".repeat(60) + " ");
    expect(chunks[1]).toBe("b".repeat(60));
  });

  it("ignores break points outside the final 20% window", () => {
    // Space at index 5 is well before minCut (0.8 * 70 = 56), so it hard-splits.
    const text = "aaaaa " + "b".repeat(200);
    const chunks = check(text, 70);
    expect(chunks[0].length).toBe(70);
  });

  it("hard-splits delimiterless input into full-length chunks", () => {
    const text = "z".repeat(250);
    const chunks = check(text, 100);
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
  });

  it("never ends a chunk on a lone high surrogate", () => {
    // Each emoji is 2 UTF-16 units; maxLen odd forces a mid-pair cut.
    const text = "😀".repeat(60);
    const chunks = check(text, 21);
    for (const c of chunks) {
      const last = c.charCodeAt(c.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      // No lone low surrogate at the start either, since pairs stay intact.
      const first = c.charCodeAt(0);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    }
    expect(chunks.join("")).toBe(text);
  });

  it("keeps emoji intact across a discord-sized split", () => {
    const text = "🎉".repeat(3000);
    const chunks = check(text, 2000);
    expect(chunks.join("")).toBe(text);
    expect([...chunks.join("")].every((ch) => ch === "🎉")).toBe(true);
  });
});
