# PLAN: Add Telegram messaging channel to Mame's gateway

## Goal

Let the user chat with Mame from the Telegram mobile app. A new long-polling
Telegram connection in the gateway mirrors the existing Discord channel:
allowlisted users' text messages route through `think()`, replies to pending
`ask_human` / approval prompts route through `provideAnswer()`, and
`Gateway.notify()` can deliver heartbeat briefs and questions to Telegram.

## Approach decisions (locked)

- **Transport:** long-polling `getUpdates` via plain `fetch` against
  `https://api.telegram.org/bot<token>/<method>` — **no new dependency**
  (consistent with the repo's "17 dependencies" philosophy; grammY is not
  needed for text-in/text-out + getFile). No webhooks: daemon sits behind
  NAT with no public URL.
- **Token:** vault key `global/TELEGRAM_BOT_TOKEN`, loaded the same way
  `startDiscord()` loads `DISCORD_BOT_TOKEN` (log error + skip channel if
  missing, never crash).
- **Outgoing format:** plain text, no `parse_mode` — avoids Telegram's
  Markdown-entity 400 errors entirely. Split at 4096 chars with the existing
  `splitMessage()`.
- **Allowlist:** numeric Telegram user IDs on the persona
  (`persona.telegram.userIds`). Non-allowlisted senders are ignored
  **silently** (no reply, no onboarding — unlike Signal).
- **channelId:** the Telegram **chat ID** (as a string) is passed as
  `Turn.channelId`, pinning ask_human/approval answers to the right chat.

## Constraints / non-goals

- Do NOT modify: `src/vault.ts`, `src/memory.ts`, `src/mcp-server.ts`, the
  tools layer (except nothing is needed there — the approval path goes
  through `askApproval()` in `src/ask-human-state.ts`).
- No group-chat support (ignore messages where `chat.type !== "private"`;
  a private chat's `chat.id` equals the sender's user ID, which keeps the
  allowlist and channelId semantics simple).
- No Telegram-side onboarding flow (Signal-style). Unknown users are dropped.
- No "think deep" / "reasoning" mode-toggle commands for Telegram in v1
  (Discord-only today; keep it that way — not in requirements).
- No document/text-file attachment inlining (photos only; text attachments
  are a Discord nicety, out of scope).

## Ordered steps

### 1. `src/config.ts` — schemas

- Add `TelegramConfigSchema` after `SignalConfigSchema`, following the
  existing shapes:
  ```ts
  const TelegramConfigSchema = z.object({
    enabled: z.boolean(),
    /** chat_id used by notify() when no project mapping applies */
    defaultChatId: z.string().optional(),
    /** chat_id -> project name (nullable), mirroring discord.channelMap */
    chatMap: z.record(z.string(), z.string().nullable()).default({}),
  });
  ```
  (`chatMap` mirrors `discord.channelMap` so notify() can route
  project-scoped briefs; keep it defaulted to `{}` so it's optional in YAML.)
- Add `telegram: TelegramConfigSchema.optional()` to `MameConfigSchema`
  (after `signal`).
- Persona: add to `PersonaConfigSchema` after `signal`:
  ```ts
  telegram: z.object({ userIds: z.array(z.number().int()) }).optional(),
  ```
  Numeric IDs per the requirement; the gateway compares `msg.from.id`
  (number) directly.
- Export `export type TelegramConfig = z.infer<typeof TelegramConfigSchema>;`
  alongside the other type exports.

### 2. `src/agent.ts` — Turn channel union

- Line 36: add `"telegram"` to the union:
  `channel: "discord" | "line" | "signal" | "telegram" | "email" | "webhook" | "cli" | "heartbeat";`

### 3. `src/ask-human-state.ts` — channel + approval

- Line 45: `export type AskHumanChannel = "discord" | "signal" | "telegram" | "cli" | "webhook";`
- In `askApproval()` (~line 261): accept telegram as a valid messaging
  channel:
  ```ts
  if (turn.channel !== "discord" && turn.channel !== "signal" && turn.channel !== "telegram") {
    throw new Error(
      `Approval-gated tools need a messaging channel (Discord, Signal, or Telegram) ...`
    );
  }
  ```

### 4. `src/gateway.ts` — Telegram client + handler

New private section `// --- Telegram (long-polling) ---` between the Signal
section and webhooks. Keep pino `log` usage and comment density consistent
with the Discord/Signal sections.

State on `Gateway`:
- `private telegramToken: string | null = null;` (set in `startTelegram`,
  read by `notify()` and the send helper)
- `private telegramPolling = false;` (loop guard)

Wire-up in `start()` after Signal:
```ts
if (this.config.telegram?.enabled && this.persona.telegram) {
  await this.startTelegram();
}
```

`private async startTelegram(): Promise<void>`:
1. `const token = await this.vault.get("global", "TELEGRAM_BOT_TOKEN");`
   — on missing token: `log.error("TELEGRAM_BOT_TOKEN not found in vault — Telegram will not start"); return;`
2. Verify token with one `getMe` call; log
   `Telegram connected as @<username>` (matches the Discord "connected as"
   log). On failure, log error and return (don't start the loop).
3. Start the long-poll loop (do not `await` it — fire and forget like the
   Discord event model):
   - `getUpdates` with `timeout: 50` (seconds, server-side long poll),
     `offset: lastUpdateId + 1`, and
     `allowed_updates: ["message"]`. Use a fetch `AbortSignal.timeout(60_000)`
     client-side guard so a hung socket can't stall the loop forever.
   - On per-request error: log at `warn`, sleep 5s, continue (network blips
     must not kill the loop).
   - Loop runs while `this.telegramPolling` is true.
4. Per update (`update.message`):
   - Skip if no `message`, or `message.chat.type !== "private"`.
   - **Allowlist:** `const userIds = this.persona.telegram?.userIds || [];`
     `if (!msg.from || !userIds.includes(msg.from.id)) continue;` — silent.
   - `const chatId = String(msg.chat.id);`
   - `const project = this.config.telegram?.chatMap?.[chatId] || undefined;`
   - **Pending-question routing** (mirrors Discord messageCreate exactly):
     ```ts
     if (msg.text && hasPendingQuestion("telegram", chatId)) {
       const delivered = provideAnswer("telegram", chatId, msg.text);
       if (delivered) {
         await this.telegramSend(chatId, "📨 Forwarded your answer to the running task. I'll let you know when it's done.");
         continue;
       }
     }
     ```
   - **Photos:** if `msg.photo` (array of sizes), take the largest
     (last element), call `getFile` → build
     `https://api.telegram.org/file/bot<token>/<file_path>` and set it on
     `turn.imageUrls`. Use `msg.caption || ""` as the message text in that
     case. NOTE in a code comment: the file URL embeds the bot token and is
     passed to the model provider for fetching, same trust model as Discord
     CDN attachment URLs. If `getFile` fails, log warn and proceed text-only.
   - Skip updates that have neither `text` nor a photo with caption-or-not
     (stickers, voice, etc.) — silently.
   - Send a `sendChatAction` "typing" action before `think()` (single shot
     is fine; Telegram typing lasts ~5s — optionally refresh on an interval
     like Discord's 8s pattern, cleared in `finally`).
   - Build the turn:
     `const turn = this.buildTurn(text, "telegram", project, undefined, undefined, chatId);`
     attach `imageUrls` if present, `const reply = await think(turn);`
   - Reply: `for (const chunk of splitMessage(reply, 4096)) await this.telegramSend(chatId, chunk);`
   - Wrap the per-update handling in try/catch (log error, continue) so one
     bad update can't kill the poll loop.

`private async telegramSend(chatId: string, text: string): Promise<void>`:
- POST `sendMessage` with `{ chat_id: chatId, text }` — **no parse_mode**.
- On non-OK response, log `error` with the Telegram error description.
- Extract a tiny `private async telegramApi(method, body)` helper for the
  fetch+JSON plumbing shared by getUpdates/getMe/getFile/sendMessage/
  sendChatAction.

Also update `handleTUICommand` `/status` and `/doctor` output to include
`telegram: !!this.telegramToken` for parity (one-liners).

### 5. `src/gateway.ts` — `notify()`

Insert a Telegram block **after the Discord block, before the Signal
fallback**:
```ts
// Fallback to Telegram
if (this.telegramToken) {
  const chatMap = this.config.telegram?.chatMap || {};
  const chatId = project
    ? Object.entries(chatMap).find(([, p]) => p === project)?.[0]
    : this.config.telegram?.defaultChatId;
  if (chatId) {
    try {
      for (const chunk of splitMessage(message, 4096)) {
        await this.telegramSend(chatId, chunk);
      }
      return;
    } catch (err) {
      log.error({ err: String(err) }, "Telegram notify failed");
    }
  }
}
```
(Return only on success so Signal/LINE still act as fallbacks, matching the
Discord block's structure.)

### 6. Docs

- `README.md`:
  - Channels bullet (line ~25): "Discord, Telegram, and Signal…".
  - ASCII diagram line ~40: add Telegram to the channel row.
  - Config example (~line 242): add
    ```yaml
    telegram:
      enabled: true
      defaultChatId: "123456789"
      # chatMap:
      #   "123456789": my-project
    ```
    and a persona snippet `telegram: { userIds: [123456789] }`, plus a note
    that the bot token lives in the vault as `global/TELEGRAM_BOT_TOKEN`
    (create via @BotFather).
  - Security section (~line 399/402): mention Telegram alongside
    Discord/Signal for approval prompts and pinned answer routing.
- `mame-docs.md`: add Telegram to the messaging-channels prose (lines ~3,
  ~63) and a short setup paragraph (BotFather token → vault, find your user
  ID via @userinfobot, add to persona `telegram.userIds`).

### 7. Tests (`tests/`, vitest — no network)

- `tests/config-telegram.test.ts`:
  - Valid `telegram` config block parses (enabled, defaultChatId, chatMap
    default `{}`).
  - Persona `telegram.userIds` accepts numbers, rejects strings
    (`safeParse` failure).
  - Config with `telegram` omitted still parses (optional).
  - Note: schemas aren't currently exported from `src/config.ts`; test via
    `loadConfig`/`loadPersona` with `MAME_HOME` pointed at a temp dir
    fixture (write config.yml / personas/test.yml in `beforeEach`), matching
    how a filesystem-touching test would work — or, simpler and preferred:
    export `MameConfigSchema` and `PersonaConfigSchema` from config.ts and
    test the schemas directly. Exporting the schemas is a one-line change
    and keeps the tests pure; do that.
- `tests/ask-human-state.test.ts` (extend existing file):
  - `askApproval` accepts `channel: "telegram"` (doesn't throw the
    "needs a messaging channel" error path; will proceed to deliverer
    checks — assert it does NOT reject with the channel message).
  - `hasPendingQuestion("telegram", chatId)` / `provideAnswer` round-trip
    with a registered telegram task, mirroring existing discord cases.
- If a pure helper emerges (e.g. picking the largest photo size), export it
  and unit-test it; otherwise skip.

### 8. Verification

Run under Node 22 in the worktree:
1. `npx tsc --noEmit` — must pass (the Turn union change will surface any
   missed switch/union sites; fix them).
2. `npm test` — all vitest suites pass, including the new ones.
3. Grep check: no new entries in `package.json` dependencies.

## Verification checklist for the reviewer

- [ ] `telegram` absent from config.yml → daemon starts exactly as before.
- [ ] `telegram.enabled: true` but no vault token → error log, no crash,
      other channels unaffected.
- [ ] Non-allowlisted Telegram user → no reply of any kind.
- [ ] Allowlisted text message → reply arrives, long replies split ≤4096.
- [ ] Message sent while a claude_code task has a pending ask_human question
      in that chat → "📨 Forwarded" ack, answer resolves the task.
- [ ] `bash`-tool approval prompt raised on a telegram turn → question
      delivered (via notify → defaultChatId), "yes" reply approves.
- [ ] Photo message → turn carries imageUrls (or logged TODO fallback).
- [ ] `tsc --noEmit` and `npm test` green.
