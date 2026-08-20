import { describe, it, expect } from "vitest";
import { MameConfigSchema, PersonaConfigSchema } from "../src/config.js";

const personaBase = {
  name: "Mame",
  soul: "SOUL-Mame.md",
  models: { default: "openrouter/qwen/qwen3.5-plus-02-15" },
};

describe("MameConfigSchema telegram", () => {
  it("parses a telegram block and defaults chatMap to {}", () => {
    const result = MameConfigSchema.safeParse({
      telegram: {
        enabled: true,
        defaultChatId: "123456789",
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.telegram).toEqual({
      enabled: true,
      defaultChatId: "123456789",
      chatMap: {},
    });
  });

  it("parses chatMap entries including null project", () => {
    const result = MameConfigSchema.safeParse({
      telegram: {
        enabled: true,
        chatMap: { "123456789": "my-project", "987": null },
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.telegram?.chatMap).toEqual({
      "123456789": "my-project",
      "987": null,
    });
  });

  it("still parses when telegram is omitted", () => {
    const result = MameConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.telegram).toBeUndefined();
  });

  it("rejects a telegram block missing enabled", () => {
    const result = MameConfigSchema.safeParse({
      telegram: { defaultChatId: "1" },
    });
    expect(result.success).toBe(false);
  });
});

describe("PersonaConfigSchema telegram", () => {
  it("accepts numeric userIds", () => {
    const result = PersonaConfigSchema.safeParse({
      ...personaBase,
      telegram: { userIds: [123456789, 42] },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.telegram?.userIds).toEqual([123456789, 42]);
  });

  it("coerces quoted string userIds to numbers", () => {
    const result = PersonaConfigSchema.safeParse({
      ...personaBase,
      telegram: { userIds: ["123456789"] },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.telegram?.userIds).toEqual([123456789]);
    }
  });

  it("rejects non-numeric userIds", () => {
    const result = PersonaConfigSchema.safeParse({
      ...personaBase,
      telegram: { userIds: ["not-a-number"] },
    });
    expect(result.success).toBe(false);
  });

  it("still parses when telegram is omitted", () => {
    const result = PersonaConfigSchema.safeParse(personaBase);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.telegram).toBeUndefined();
  });
});
