# REVIEW: pi-ai / pi-agent-core removal (v0.4.0 branch)

Adversarial review of `arjuna/shed-pi-ai-pi-agent-core` against PLAN.md and the
original brief. Three independent lenses (correctness, approval/security,
scope/spec) plus independent re-verification of every claim below.

## Verification re-run (independent, not trusted from commit messages)

- `mise x node@22 -- npx tsc --noEmit` — clean.
- `mise x node@22 -- npm test` — **93/93 pass** (67 baseline unmodified + 26 new:
  llm-client 14, llm-loop 4, tools-approval 4, heartbeat-parse 4). No
  pre-existing test file was modified or deleted.
- `npm run build` — succeeds.
- **Live smoke test (ran during this review)**: `openrouter/x-ai/grok-4.5`
  returned a reply with 1 tool round-trip (`echo` → `echoed:ping` → model
  reported it). Bogus model `openrouter/x-ai/grok-99` surfaced OpenRouter's
  error verbatim: `{"error":{"message":"x-ai/grok-99 is not a valid model
  ID","code":400}}`. No systemd service restart; vault key loaded from
  `~/.mame/master.key` for a one-shot tsx script only. **Acceptance bar met.**
- Deps: both `@mariozechner/*` and `@anthropic-ai/sdk` gone,
  `@sinclair/typebox@0.34.49` added — net −2, README's "16 dependencies" claim
  accurate. Zero straggler imports (`mariozechner`, `@anthropic-ai/sdk`) in
  src/ and tests/; `npm ls` clean. No catalog/allowlist anywhere in `src/llm/`.
- Approval gate: `enforceApproval` in `src/tools/index.ts:65-100` is
  byte-identical to main (same `AFFIRMATIVE_RE`, same fail-closed paths);
  `getLoopTools` calls it once per flagged call **before/outside** the p-retry
  budget (`src/tools/index.ts:118-119`), matching main's
  `toolHandlerToAgentTool`. Denial reaches the model as an error tool result
  via the loop's catch (`src/llm/loop.ts:152-163`); execute never runs. The
  once-outside-retries property is genuinely asserted by
  `tests/tools-approval.test.ts:90-111` (real p-retry, execute fails 429 once →
  approval asked once, execute called twice).
- p-retry 8.0.0 API usage verified: `shouldRetry` / `onFailedAttempt` both take
  the `{error, attemptNumber, retriesLeft}` context object in v8 — the code's
  destructuring is correct.
- Constraints held: `src/mcp-server.ts`, `src/ask-human-state.ts`, vault,
  memory internals, gateway channels absent from the diff entirely.
  Version 0.4.0 in `package.json:3`, README:3, `src/cli.ts:677`.
- `src/llm/loop.ts`: every tool_call gets exactly one `role:"tool"` result
  (parse-error / unknown-tool / success / error paths all covered);
  `toolChoice` sent only on iteration 0; iteration cap logs + appends a
  visible note. No API-key material in any log or error path.

## MUST-FIX

1. **Buffer trim can orphan `role:"tool"` messages → provider 400s that never
   self-heal** — `src/agent.ts:53-56`. `setHistory` trims with
   `messages.slice(-MAX_BUFFER_SIZE)` over raw OpenAI wire messages. When the
   cut lands inside an assistant-`tool_calls` / `tool`-results pair, the
   trimmed history *starts* with `role:"tool"` messages whose parent assistant
   message was dropped. OpenAI-compatible providers reject that with 400
   ("messages with role 'tool' must follow a message with 'tool_calls'"), and
   because `think()` catches the error *before* `setHistory` runs, the corrupt
   buffer is never repaired — every subsequent turn on that
   persona:channel:project key returns "Something went wrong…" until the buffer
   happens to trim cleanly. On main this was safe because pi-ai owned wire
   translation; with the in-repo client it is a guaranteed request-shape
   violation for any tool-heavy conversation (one `think()` can add many
   messages since each tool call contributes 2+). A single tool-using exchange
   past 20 buffered messages triggers it. **Fix:** after slicing, drop leading
   `role:"tool"` messages (and ideally also a leading assistant message
   carrying `tool_calls`, walking forward to the first `user`/plain message):

   ```ts
   let trimmed = messages.slice(-MAX_BUFFER_SIZE);
   while (trimmed.length && trimmed[0].role === "tool") trimmed = trimmed.slice(1);
   ```

   Add a unit test that a >20-message transcript ending mid-pair produces a
   history not starting with `role:"tool"`.

## SHOULD-FIX

2. **`content: null` assistant messages stored in history** —
   `src/llm/loop.ts:93-97`. On a no-tool-calls response with null content
   (empty stop, length/filter finishes), the loop pushes
   `{role:"assistant", content: null}` without `tool_calls` into the transcript
   that `setHistory` persists and re-sends. The OpenAI spec requires assistant
   content non-null unless `tool_calls` is present; several providers 400 on
   it. **Fix:** `content: response.content ?? ""` on that branch.

3. **`isTransientError` widened vs main; `instanceof TypeError` misclassifies
   tool bugs as transient** — `src/llm/errors.ts:19-41` (now shared with tool
   execution). Main's tool-side predicate was timeout/econnreset/econnrefused +
   429/502/503/504. The new one adds blanket `error instanceof TypeError`,
   HTTP 500, and broad substrings (`"network"`, `fetch failed`, …). Two
   consequences: (a) runtime TypeErrors from tool-handler bugs ("cannot read
   properties of undefined") are flagged transient — p-retry 8 happens to
   abort non-network TypeErrors itself, so no re-execution occurs, but the
   model is then told `retriesExhausted: true` for a plain code bug
   (`src/llm/loop.ts:160`), steering it to retry a broken call; (b) an
   **approved** flagged tool whose execute throws a 500-status or
   "network"-worded error now silently re-executes up to 2 more times under
   the single original approval — a wider post-approval retry surface than
   main. **Fix:** drop the `instanceof TypeError` clause (fetch network
   TypeErrors are already covered by the message substrings); consider
   restoring the narrower status set for the tool-execution path or using
   `retries: 0` for `requiresApproval` handlers.

4. **`mame-docs.md` still documents the removed three-backend routing** —
   `mame-docs.md:440-460` (also ~309, 337-338, 455): table lists direct
   Anthropic via `@anthropic-ai/sdk` + `ANTHROPIC_API_KEY` and `google/` ids,
   with example configs `default: google/gemini-3.1-flash-lite-preview` and a
   bare `claude-sonnet-*` id — all removed in 0.4.0. PLAN Step 5 only named
   README, but shipped docs now contradict shipped behavior. **Fix:** rewrite
   to the two-route story (openrouter/ + `MAME_LLM_BASE_URL` escape hatch),
   `openrouter/google/...` replacements.

5. **Example persona uses a reasoning-mandatory model without
   `thinkingLevel`** — `deploy/example-personas/mike-minimax.yml:6`
   (`openrouter/minimax/minimax-m2.7`). PLAN's own risk section says exactly
   these models now need an explicit `thinkingLevel` (no catalog → no
   auto-"medium"), so the flagship example may fail out of the box. **Fix:**
   add `thinkingLevel: medium` to the example; double-check real deployed
   personas (`~/.mame/personas/*.yml`) for the same gap.

6. **Second forced-tool iteration can erase captured schedule entries** —
   `src/heartbeat.ts:120` (`maxIterations: 2`): after a successful forced
   `submit_schedule` on iteration 1, a second chat call always happens; if the
   model calls `submit_schedule` again with an empty payload, `captured` is
   overwritten and good entries are lost. **Fix:** ignore subsequent calls
   once `captured !== null` (or stop the loop after first capture).

## NITS

7. `src/llm/client.ts:168` — `HTTP-Referer: "https://github.com/mame"` points
   at an unrelated GitHub user. Use the real repo URL.
8. `src/llm/client.ts:212-215` — the manual `retryAfterMs` sleep inside
   `onFailedAttempt` runs *in addition to* p-retry's own backoff delay, so a
   429 with `Retry-After: 30` waits ~31s+. Harmless, doubled waiting.
9. `src/tools/index.ts:145` — errors are re-wrapped as `new Error(errMsg)`,
   dropping the original `status`, so status-based transients report
   `retriesExhausted: false` to the model (main reported true).
10. `src/llm/loop.ts:17-22` — nothing in the loop enforces approval; the
    invariant depends on every caller building side-effecting tools via
    `getLoopTools`. Add a comment on `LoopTool.execute` saying approval
    enforcement is the wrapper's responsibility. (Same structural property as
    main; not a regression.)
11. Behavior change (arguably intended): https image URLs are no longer
    fetched-and-inlined locally; the provider now fetches them. Signed CDN
    URLs (Discord) generally work, but unfetchable images now produce a
    provider error instead of being silently dropped.
12. No test covers an approval *denial* surfacing to the model as an error
    tool result through `runAgentLoop` (the loop-side catch path).
13. Provider error bodies (sanitized, ≤2000 chars) reach users verbatim via
    "Something went wrong… Error: …" — content-injection surface only, no
    secrets. Consider code-fencing for user-facing delivery.

## Verdict

The build faithfully implements PLAN.md and the brief: catalog gone, provider
trusted, approval gate preserved verbatim, deps −2, all 67 baseline tests
green, live grok-4.5 smoke test passes end to end. One real must-fix remains —
the conversation-buffer trim (finding 1) will break tool-heavy conversations in
production and should land before 0.4.0 ships.
