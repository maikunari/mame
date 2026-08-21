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

function hasTransientMessage(
  error: unknown,
  needles: readonly string[]
): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  return needles.some((n) => msg.includes(n));
}

function hasTransientStatus(error: unknown, statuses: ReadonlySet<number>): boolean {
  if (typeof error !== "object" || error === null || !("status" in error)) return false;
  return statuses.has((error as { status: number }).status);
}

const LLM_TRANSIENT_MESSAGES = [
  "timeout",
  "econnreset",
  "econnrefused",
  "fetch failed",
  "network",
  "socket hang up",
  "enotfound",
  "eai_again",
] as const;

const TOOL_TRANSIENT_MESSAGES = ["timeout", "econnreset", "econnrefused"] as const;

const LLM_TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const TOOL_TRANSIENT_STATUS = new Set([429, 502, 503, 504]);

/**
 * Transient for the LLM HTTP client: network failures plus
 * HTTP 429/500/502/503/504. Fetch TypeErrors are covered by the
 * message substrings ("fetch failed", "network") — do not treat
 * every TypeError as transient (tool-handler bugs are TypeErrors too).
 */
export function isTransientError(error: unknown): boolean {
  return (
    hasTransientMessage(error, LLM_TRANSIENT_MESSAGES) ||
    hasTransientStatus(error, LLM_TRANSIENT_STATUS)
  );
}

/**
 * Narrower tool-execution predicate matching the pre-0.4.0 gate:
 * timeout/econnreset/econnrefused plus HTTP 429/502/503/504.
 * HTTP 500 and generic "network" wording are not retried after approval.
 */
export function isTransientToolError(error: unknown): boolean {
  return (
    hasTransientMessage(error, TOOL_TRANSIENT_MESSAGES) ||
    hasTransientStatus(error, TOOL_TRANSIENT_STATUS)
  );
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
