# REVIEW: Telegram messaging channel (arjuna/add-telegram-messaging-channel)

Reviewed against PLAN.md and the original brief. Verification re-run locally:
`npm test` — 58/58 pass (including new `tests/config-telegram.test.ts` and
telegram cases in `tests/ask-human-state.test.ts`); `npx tsc --noEmit` — clean;
`git diff main...HEAD` touches only the sanctioned files; no new dependencies
in package.json. Spec coverage is essentially complete: transport, vault token,
config schemas, allowlist, channelId pinning, Turn/AskHumanChannel/askApproval
unions, notify() ordering, 4096 split with plain text, photo → imageUrls, and
docs all match the plan. The findings below are about runtime behavior, not
missing requirements.

## MUST-FIX

### 1. Serialized poll loop deadlocks the Telegram approval flow

`src/gateway.ts:493` — `pollTelegram()` `await`s `handleTelegramUpdate()`
inside the getUpdates loop, and the handler `await`s `think(turn)`
(`src/gateway.ts:562`). An approval-gated tool (`bash`, `self_modify`) blocks
inside `think()` on `askApproval()` (`src/tools/index.ts:107`) waiting for the
user's reply — but that reply arrives as a Telegram update the loop can no
longer fetch, because the loop is blocked inside `think()`. The approval
prompt therefore *always* times out (5 min) and fails closed when answered on
Telegram; a pending `ask_human` question from a running turn has the same
problem. Discord doesn't have this bug because each `messageCreate` event
handler runs concurrently (`src/gateway.ts:129`), so the pending-question
check at `src/gateway.ts:144` fires mid-task.

**Failure scenario:** allowlisted user asks Mame on Telegram to run a bash
command → approval prompt delivered → user replies "yes" → reply is never
polled → approval times out, tool denied; the "yes" then replays as a fresh
`think()` turn.

**Fix:** dispatch the handler without awaiting it in the loop —
`void this.handleTelegramUpdate(update).catch(...)` (mirroring Discord's
fire-per-event model), or await only the cheap pending-question routing
inline and run the `think()` branch detached.

### 2. Restart replays already-processed updates

`src/gateway.ts:498-501` (`lastUpdateId` starts at 0; offset only advances on
the *next* getUpdates call). The final batch processed before a shutdown/crash
is never confirmed to Telegram, so on every restart those messages are
re-fetched and re-run through `think()` — duplicate replies, and potentially a
re-raised bash approval prompt, on every `pm2 restart`. (Messages sent while
the daemon was down also replay; that part is arguably a feature, but the
duplicate re-processing of already-answered messages is not.)

**Fix:** on startup, drain the backlog once with `getUpdates { offset: -1 }`
(or fetch-and-discard updates older than startup) before entering the loop,
and/or confirm processed batches promptly with an empty
`getUpdates { offset: lastUpdateId + 1, timeout: 0 }` after handling.

## SHOULD-FIX

### 3. Bot token shipped to the model provider inside image URLs

`src/gateway.ts:544` — the photo file URL
`https://api.telegram.org/file/bot<TOKEN>/<path>` embeds the bot token and is
placed on `turn.imageUrls`, which is sent to the external model provider. The
code comment claims "same trust model as Discord CDN attachment URLs", but
Discord CDN URLs carry no credential — this URL contains the full bot token,
which grants complete control of the bot to anyone who sees it (provider logs,
transcripts, or a model that echoes the URL). Plan-sanctioned, so not a spec
violation, but the trust-model equivalence in the comment is wrong.
**Fix:** download the file bytes locally and pass a data URL / re-hosted URL,
or at minimum correct the comment and accept the risk explicitly.

### 4. `getMe` can stall gateway startup

`src/gateway.ts:454` — `start()` awaits `startTelegram()` before
`startWebhooks()`/`startTUI()` (`src/gateway.ts:111-116`), and the `getMe`
call has no AbortSignal. A hung connection to api.telegram.org delays
webhooks and the TUI for undici's default timeout. **Fix:** pass
`AbortSignal.timeout(10_000)` to the `getMe` call (the helper already accepts
one), or fire-and-forget `startTelegram()`.

### 5. Photo-with-caption replies bypass pending-question routing

`src/gateway.ts:515` — the `hasPendingQuestion` check is gated on `msg.text`,
but a photo message carries its text in `msg.caption`. A user answering an
ask_human question with an annotated screenshot has the caption dispatched as
a brand-new `think()` turn while the question times out. **Fix:** check
`msg.text || msg.caption` for the pending-question branch.

### 6. `chatMap` group chats can receive questions no one can answer

`src/config.ts:52` documents `chatMap` as mirroring `discord.channelMap`, and
`notify()` (`src/gateway.ts:870-886`) will deliver briefs and ask_human
questions to any mapped chat — but inbound handling drops everything where
`chat.type !== "private"` (`src/gateway.ts:513`). A group chat mapped to a
project receives questions whose replies are silently discarded (10-min
timeout). **Fix:** document that chatMap values must be private-chat IDs, or
validate/warn at startup.

### 7. No 429/`retry_after` handling drops reply tails

`src/gateway.ts:435-442,563` — a long reply split into several 4096-char
chunks can hit Telegram's rate limit mid-loop; `telegramSend` throws and the
remaining chunks are silently lost (surfaces only as a log line). **Fix:**
on `error_code: 429`, sleep `retry_after` seconds and retry the chunk once.

## NITS

- `src/gateway.ts:86` — `telegramPolling` is set true and never false; no
  stop path exists (consistent with Discord, which is also never destroyed —
  fine, but then the flag is dead weight).
- `src/gateway.ts:505-509` — a permanently bad token (401) or a webhook
  conflict (409) retries every 5s forever with identical warn spam; consider
  escalating backoff or halting on 401/409.
- `src/gateway.ts:538-551` — a caption-less photo whose `getFile` fails
  proceeds to `think()` with an empty message; skip the turn instead.
- `src/gateway.ts:426-433` — `telegramApi` never checks `res.status`; an HTML
  5xx/proxy body makes `res.json()` throw a generic parse error (caught by the
  loop, but the log loses the status code).
- Approval/ask_human prompts are *delivered* via `notify(undefined, ...)`,
  which prefers Discord's defaultChannel even when the answer is pinned to a
  Telegram chat (pre-existing limitation, TODO'd in `src/index.ts:120-124`;
  affects Signal identically — noting it because with two channels enabled
  the question and the only valid reply venue now diverge more often).
- `notify()` fallback order change (Telegram above Signal) silently reorders
  delivery for existing Signal users who enable Telegram — intended per the
  brief, but worth a line in README's notification docs.
- PLAN's "typing refresh like Discord's 8s pattern" was implemented at 4s
  (`src/gateway.ts:552`) — arguably more correct for Telegram's ~5s typing
  window; no action.

## Verdict

Spec-complete and well-tested at the unit level, but **not mergeable as-is**:
must-fix #1 breaks the brief's approval/ask_human requirement end-to-end on
Telegram (replies can never be polled while `think()` is in flight), and #2
causes duplicate message processing on every restart.
