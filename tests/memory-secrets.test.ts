import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// Embeddings would load a transformers.js model (slow / network); stub it out.
// remember() tolerates a null embedding and still writes the row.
vi.mock("../src/embedding.js", () => ({
  EMBEDDING_DIMENSIONS: 384,
  embed: async () => null,
  warmUpEmbedding: async () => {},
}));

let home: string;
let memory: typeof import("../src/memory.js");

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mame-mem-"));
  process.env.MAME_HOME = home;
  vi.resetModules();
  memory = await import("../src/memory.js");
});

afterAll(() => {
  delete process.env.MAME_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

const SECRETS: Array<[string, string]> = [
  ["openai-style sk- key", "the key is sk-abcdefghijklmnopqrstuvwxyz012345"],
  ["github PAT", "token ghp_" + "A".repeat(36)],
  ["aws access key", "creds AKIAIOSFODNN7EXAMPLE"],
  ["64-char hex", "master key " + "a1b2c3d4".repeat(8)],
  [
    "JWT",
    "auth eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXkw",
  ],
];

describe("remember() secret guard", () => {
  it.each(SECRETS)("refuses to store %s", async (_name, content) => {
    await expect(memory.remember(content)).rejects.toThrow(/looks like a secret/);
  });

  it("names the matched pattern in the error", async () => {
    await expect(memory.remember("AKIAIOSFODNN7EXAMPLE")).rejects.toThrow(/aws-access-key/);
  });

  it("points the user at the vault", async () => {
    await expect(memory.remember("AKIAIOSFODNN7EXAMPLE")).rejects.toThrow(/vault/i);
  });

  it("stores ordinary content and returns a row id", async () => {
    const id = await memory.remember("Mike prefers his coffee black.", "mame", "preference", 0.8);
    expect(typeof id).toBe("number");
    expect(id).toBeGreaterThan(0);

    const rows = await memory.listMemories(undefined, 50);
    expect(rows.some((r: any) => r.content === "Mike prefers his coffee black.")).toBe(true);
  });

  it("does not flag prose that merely mentions keys", async () => {
    await expect(
      memory.remember("Remember to rotate the AWS key next quarter.")
    ).resolves.toBeGreaterThan(0);
  });

  it("writes nothing when the guard fires", async () => {
    const before = (await memory.listMemories(undefined, 1000)).length;
    await expect(memory.remember("sk-abcdefghijklmnopqrstuvwxyz012345")).rejects.toThrow();
    expect((await memory.listMemories(undefined, 1000)).length).toBe(before);
  });

  it("creates the DB inside the temp MAME_HOME", () => {
    expect(fs.existsSync(path.join(home, "memory.db"))).toBe(true);
  });
});
