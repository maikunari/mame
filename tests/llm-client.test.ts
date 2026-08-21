import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chat, resolveRoute } from "../src/llm/client.js";
import { LlmError } from "../src/llm/errors.js";
import { GENERIC_BACKEND_REMOVED_ERROR } from "../src/llm/types.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function textResponse(body: string, status: number, headers?: Record<string, string>): Response {
  return new Response(body, { status, headers });
}

function completion(overrides: {
  content?: string | null;
  tool_calls?: unknown[];
  finish_reason?: string;
} = {}) {
  return {
    choices: [
      {
        finish_reason: overrides.finish_reason ?? "stop",
        message: {
          role: "assistant",
          content: overrides.content === undefined ? "hello" : overrides.content,
          tool_calls: overrides.tool_calls,
        },
      },
    ],
  };
}

describe("resolveRoute", () => {
  const envKeys = ["OPENROUTER_API_KEY", "MAME_LLM_BASE_URL", "MAME_LLM_API_KEY"] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of envKeys) saved[k] = process.env[k];
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.MAME_LLM_BASE_URL;
    delete process.env.MAME_LLM_API_KEY;
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("routes openrouter/x-ai/grok-4.5 to OpenRouter with model x-ai/grok-4.5", () => {
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    const route = resolveRoute("openrouter/x-ai/grok-4.5");
    expect(route.label).toBe("openrouter");
    expect(route.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(route.modelId).toBe("x-ai/grok-4.5");
    expect(route.apiKey).toBe("sk-or-test");
  });

  it("routes an unprefixed model via MAME_LLM_BASE_URL when set", () => {
    process.env.MAME_LLM_BASE_URL = "https://api.example.com/v1/";
    process.env.MAME_LLM_API_KEY = "local-key";
    const route = resolveRoute("my-local-model");
    expect(route.label).toBe("generic");
    expect(route.baseUrl).toBe("https://api.example.com/v1");
    expect(route.modelId).toBe("my-local-model");
    expect(route.apiKey).toBe("local-key");
  });

  it("rejects unprefixed models without MAME_LLM_BASE_URL, naming openrouter", () => {
    expect(() => resolveRoute("anthropic/claude-opus-4-5")).toThrow(LlmError);
    expect(() => resolveRoute("google/gemini-2.5-pro")).toThrow(GENERIC_BACKEND_REMOVED_ERROR);
    expect(() => resolveRoute("google/gemini-2.5-pro")).toThrow(/openrouter/);
    expect(() => resolveRoute("google/gemini-2.5-pro")).toThrow(/MAME_LLM_BASE_URL/);
  });

  it("rejects openrouter routes when OPENROUTER_API_KEY is missing", () => {
    expect(() => resolveRoute("openrouter/x-ai/grok-4.5")).toThrow(/OPENROUTER_API_KEY/);
  });
});

describe("chat request shaping", () => {
  const envKeys = ["OPENROUTER_API_KEY", "MAME_LLM_BASE_URL", "MAME_LLM_API_KEY"] as const;
  const saved: Record<string, string | undefined> = {};
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    for (const k of envKeys) saved[k] = process.env[k];
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    delete process.env.MAME_LLM_BASE_URL;
    delete process.env.MAME_LLM_API_KEY;
    fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(completion())));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function lastBody(): Promise<Record<string, unknown>> {
    expect(fetchMock).toHaveBeenCalled();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    return JSON.parse(init.body as string);
  }

  it("posts to OpenRouter chat/completions with system message first", async () => {
    await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "you are mame",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(fetchMock.mock.calls[0][0]).toBe(OPENROUTER_URL);
    const body = await lastBody();
    expect(body.model).toBe("x-ai/grok-4.5");
    expect(body.messages).toEqual([
      { role: "system", content: "you are mame" },
      { role: "user", content: "hi" },
    ]);
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-or-test");
    expect(headers["X-Title"]).toBe("Mame");
    expect(headers["HTTP-Referer"]).toBeTruthy();
  });

  it("serializes tools to OpenAI format and passes tool_choice through", async () => {
    await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "parse" }],
      tools: [
        {
          type: "function",
          function: {
            name: "submit_schedule",
            description: "Submit entries",
            parameters: { type: "object", properties: { entries: { type: "array" } } },
          },
        },
      ],
      toolChoice: { type: "function", function: { name: "submit_schedule" } },
    });
    const body = await lastBody();
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "submit_schedule",
          description: "Submit entries",
          parameters: { type: "object", properties: { entries: { type: "array" } } },
        },
      },
    ]);
    expect(body.tool_choice).toEqual({
      type: "function",
      function: { name: "submit_schedule" },
    });
  });

  it("preserves image_url parts for data: and https: URLs", async () => {
    const dataUrl = "data:image/png;base64,aaaa";
    const httpsUrl = "https://cdn.example.com/pic.png";
    await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: dataUrl } },
            { type: "image_url", image_url: { url: httpsUrl } },
          ],
        },
      ],
    });
    const body = await lastBody();
    const user = (body.messages as Array<{ role: string; content: unknown }>)[1];
    expect(user.content).toEqual([
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: dataUrl } },
      { type: "image_url", image_url: { url: httpsUrl } },
    ]);
  });

  it("omits reasoning when thinkingLevel is off or unset", async () => {
    await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      thinkingLevel: "off",
    });
    expect(await lastBody()).not.toHaveProperty("reasoning");

    fetchMock.mockClear();
    await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(await lastBody()).not.toHaveProperty("reasoning");
  });

  it("maps low/medium/high thinkingLevel to reasoning.effort", async () => {
    for (const effort of ["low", "medium", "high"] as const) {
      fetchMock.mockClear();
      await chat({
        model: "openrouter/x-ai/grok-4.5",
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        thinkingLevel: effort,
      });
      expect((await lastBody()).reasoning).toEqual({ effort });
    }
  });
});

describe("chat error surfacing and retries", () => {
  const savedKey = process.env.OPENROUTER_API_KEY;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = savedKey;
  });

  it("includes a 400 body verbatim in the thrown error", async () => {
    fetchMock.mockResolvedValue(textResponse('{"error":{"message":"model grok-99 not found"}}', 400));
    await expect(
      chat({
        model: "openrouter/x-ai/grok-99",
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
      })
    ).rejects.toThrow('{"error":{"message":"model grok-99 not found"}}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a 429 then succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(textResponse("rate limited", 429, { "retry-after": "0" }))
      .mockResolvedValueOnce(jsonResponse(completion({ content: "ok after retry" })));

    const result = await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.content).toBe("ok after retry");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("throws after the retry budget on consecutive 500s", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(textResponse("internal error wall", 500)));
    await expect(
      chat({
        model: "openrouter/x-ai/grok-4.5",
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
      })
    ).rejects.toThrow(/internal error wall/);
    // retries: 2 → 3 total attempts
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 15_000);
});

describe("chat tool_calls parsing", () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "sk-or-test";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses well-formed tool call arguments", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          completion({
            content: null,
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "memory", arguments: '{"query":"foo"}' },
              },
            ],
          })
        )
      )
    );
    const result = await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "remember" }],
    });
    expect(result.toolCalls).toEqual([
      {
        id: "call_1",
        name: "memory",
        arguments: { query: "foo" },
        argumentsRaw: '{"query":"foo"}',
        argumentsParseError: undefined,
      },
    ]);
  });

  it("keeps malformed JSON arguments instead of throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          completion({
            content: null,
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "call_bad",
                type: "function",
                function: { name: "memory", arguments: "not-json{{" },
              },
            ],
          })
        )
      )
    );
    const result = await chat({
      model: "openrouter/x-ai/grok-4.5",
      system: "sys",
      messages: [{ role: "user", content: "x" }],
    });
    expect(result.toolCalls[0].argumentsParseError).toBe(true);
    expect(result.toolCalls[0].argumentsRaw).toBe("not-json{{");
    expect(result.toolCalls[0].arguments).toEqual({});
  });
});
