import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const KEY_A = "a".repeat(64);

let home: string;

async function loadVault() {
  vi.resetModules();
  const mod = await import("../src/vault.js");
  return mod.Vault;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mame-vault-"));
  vi.stubEnv("MAME_HOME", home);
  vi.stubEnv("MAME_MASTER_KEY", KEY_A);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Vault master key validation", () => {
  it("throws when MAME_MASTER_KEY is missing", async () => {
    vi.stubEnv("MAME_MASTER_KEY", "");
    const Vault = await loadVault();
    expect(() => new Vault()).toThrow(/MAME_MASTER_KEY environment variable not set/);
  });

  it("throws when the key is the wrong length", async () => {
    vi.stubEnv("MAME_MASTER_KEY", "abcdef");
    const Vault = await loadVault();
    expect(() => new Vault()).toThrow(/64 hex characters/);
  });

  it("throws when the key is non-hex", async () => {
    vi.stubEnv("MAME_MASTER_KEY", "z".repeat(64));
    const Vault = await loadVault();
    expect(() => new Vault()).toThrow(/64 hex characters/);
  });

  it("isAvailable reflects presence of the env var", async () => {
    const Vault = await loadVault();
    expect(Vault.isAvailable()).toBe(true);
    vi.stubEnv("MAME_MASTER_KEY", "");
    expect(Vault.isAvailable()).toBe(false);
  });
});

describe("Vault storage", () => {
  it("round-trips a secret through encryption on disk", async () => {
    const Vault = await loadVault();
    const v = new Vault();
    await v.set("proj", "API_KEY", "s3cret-value-🎉");

    const file = path.join(home, ".vault", "proj.enc");
    const raw = fs.readFileSync(file);
    expect(raw.includes(Buffer.from("s3cret-value"))).toBe(false);

    // A brand new Vault instance (fresh module) reads the same value back.
    const Vault2 = await loadVault();
    expect(await new Vault2().get("proj", "API_KEY")).toBe("s3cret-value-🎉");
  });

  it("fails to decrypt with a different master key", async () => {
    const Vault = await loadVault();
    await new Vault().set("proj", "K", "v");
    vi.stubEnv("MAME_MASTER_KEY", "b".repeat(64));
    const Vault2 = await loadVault();
    await expect(new Vault2().get("proj", "K")).rejects.toThrow();
  });

  it("supports set/get/delete/list and getAll", async () => {
    const Vault = await loadVault();
    const v = new Vault();
    expect(await v.list("p")).toEqual([]);
    expect(await v.get("p", "nope")).toBeUndefined();

    await v.set("p", "A", "1");
    await v.set("p", "B", "2");
    expect((await v.list("p")).sort()).toEqual(["A", "B"]);
    expect(await v.getAll("p")).toEqual({ A: "1", B: "2" });

    await v.set("p", "A", "1b");
    expect(await v.get("p", "A")).toBe("1b");

    await v.delete("p", "A");
    expect(await v.list("p")).toEqual(["B"]);
    expect(await v.get("p", "A")).toBeUndefined();
  });

  it("keeps projects isolated", async () => {
    const Vault = await loadVault();
    const v = new Vault();
    await v.set("one", "K", "1");
    await v.set("two", "K", "2");
    expect(await v.get("one", "K")).toBe("1");
    expect(await v.get("two", "K")).toBe("2");
  });

  it("writes the .enc file with mode 0600 and the dir 0700", async () => {
    const Vault = await loadVault();
    await new Vault().set("proj", "K", "v");
    const fileMode = fs.statSync(path.join(home, ".vault", "proj.enc")).mode & 0o777;
    const dirMode = fs.statSync(path.join(home, ".vault")).mode & 0o777;
    expect(fileMode).toBe(0o600);
    expect(dirMode).toBe(0o700);
  });

  it("leaves no .tmp files behind after atomic writes", async () => {
    const Vault = await loadVault();
    const v = new Vault();
    await v.set("proj", "K", "v");
    await v.set("proj", "K2", "v2");
    await v.delete("proj", "K");
    const entries = fs.readdirSync(path.join(home, ".vault"));
    expect(entries).toEqual(["proj.enc"]);
  });

  it("produces a different ciphertext each save (random IV)", async () => {
    const Vault = await loadVault();
    const v = new Vault();
    const file = path.join(home, ".vault", "proj.enc");
    await v.set("proj", "K", "same");
    const first = fs.readFileSync(file);
    await v.set("proj", "K", "same");
    const second = fs.readFileSync(file);
    expect(first.equals(second)).toBe(false);
    expect(await v.get("proj", "K")).toBe("same");
  });
});
