// src/llm/errors.ts — LLM + tool transient-error helpers.

export class LlmError extends Error {
  status?: number;
  retryAfterMs?: number;

  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "LlmError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Transient = worth retrying: network timeouts/resets, fetch failures,
 * and HTTP 429/502/503/504. Shared by the LLM client and tool execution.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (
      msg.includes("timeout") ||
      msg.includes("econnreset") ||
      msg.includes("econnrefused") ||
      msg.includes("fetch failed") ||
      msg.includes("network") ||
      msg.includes("socket hang up") ||
      msg.includes("enotfound") ||
      msg.includes("eai_again")
    ) {
      return true;
    }
  }
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status: number }).status;
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
  }
  return false;
}

/** Strip HTML error walls and cap length so we don't dump a whole CDN page. */
export function sanitizeErrorBody(body: string, max = 2000): string {
  return body.replace(/<[^>]+>/g, "").trim().slice(0, max);
}

/**
 * Parse Retry-After as delta-seconds or HTTP-date. Returns milliseconds
 * only when the wait is present and sane (< 60s).
 */
export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0 && seconds < 60) {
    return seconds * 1000;
  }
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) {
    const ms = date - Date.now();
    if (ms > 0 && ms < 60_000) return ms;
  }
  return undefined;
}
