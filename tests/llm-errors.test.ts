import { describe, expect, it } from "vitest";
import { isTransientError, isTransientToolError } from "../src/llm/errors.js";

describe("isTransientError (LLM client)", () => {
  it("does not treat a generic TypeError as transient", () => {
    expect(isTransientError(new TypeError("cannot read properties of undefined"))).toBe(false);
  });

  it("treats fetch-failed TypeErrors as transient via the message", () => {
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
  });

  it("treats HTTP 500 as transient for the LLM client", () => {
    expect(isTransientError(Object.assign(new Error("wall"), { status: 500 }))).toBe(true);
  });
});

describe("isTransientToolError", () => {
  it("does not retry HTTP 500 or TypeError tool bugs", () => {
    expect(isTransientToolError(Object.assign(new Error("wall"), { status: 500 }))).toBe(false);
    expect(isTransientToolError(new TypeError("cannot read properties of undefined"))).toBe(false);
  });

  it("still retries 429 / timeout / econnreset", () => {
    expect(isTransientToolError(Object.assign(new Error("rate limited"), { status: 429 }))).toBe(true);
    expect(isTransientToolError(new Error("connect ECONNRESET"))).toBe(true);
    expect(isTransientToolError(new Error("request timeout"))).toBe(true);
  });
});
