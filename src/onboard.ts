// src/onboard.ts — Onboarding interview (CLI + messaging channel support)
//
// Evening 3 of the pi-ai migration. What changed:
//
// - runOnboardingConversation() now uses pi-agent-core's Agent class instead
//   of a hand-rolled chatCompletion + tool-execution while-loop. Every call
//   to Agent.prompt() runs one model turn (plus any tool calls it makes),
//   and the loop between turns is driven by the send/receive callbacks.
//
// - Onboarding tools are now AgentTool<TypeBox> shaped, defined inline in
//   getOnboardingAgentTools(). They close over the send callback so they
//   can give the user per-tool feedback as work happens.
//
// - Closed-choice interview questions present numbered options and accept
//   numeric replies; both prompt strings instruct the model to confirm
//   selections in words before writing config.

import fs from "fs";
import path from "path";
import readline from "readline";
import { execFileSync } from "child_process";
import { MAME_HOME } from "./config.js";
import { Vault } from "./vault.js";
import { Agent, type AgentTool } from "@mariozechner/pi-agent-core";
import {
  Type,
  getModel,
  type KnownProvider,
  type Static,
  type TextContent,
} from "@mariozechner/pi-ai";
import { parseModelString } from "./model-router.js";

// --- Onboarding prompt for Signal users (simpler — no platform setup questions) ---
const SIGNAL_ONBOARDING_PROMPT = `You are setting up a new Mame agent for someone who just messaged you on Signal.
This is their first message. Be warm, welcoming, and concise. Ask one question at a time.
Conduct the interview in whatever language they message you in. Numbered option lists carry over in Japanese — keep the same numbering; option labels may be Japanese, but tool/config identifiers stay in English.

CLOSED-CHOICE RULES (every closed question, in both English and Japanese):
- Present a numbered list. Accept the number, a comma-separated list of numbers for multi-select, or the equivalent words.
- After each closed-choice reply, echo the interpreted selection in words and wait for a yes/no (e.g. "Personality: casual — correct?"). Numeric input is easy to fat-finger.
- Before generating config, recap every closed-choice selection in words one more time and wait for confirmation.
- Free-form questions (names, timezone, weather city) stay free-form — do not number those.

You need to learn:
1. What language do they prefer? Respond in their language from the start — if they write in Japanese, switch to Japanese. If unclear, ask numbered: 1) English  2) 日本語
2. What should I call you? (their name) — free-form
3. What would you like to name me? (agent name — this will become your Signal display name) — free-form
4. What's my personality? Numbered:
   1) serious
   2) casual
   3) playful
   4) technical
   5) custom (then ask them to describe)
   Give a one-line example of each. Accept the number or the word.
5. What will you primarily use me for? Numbered multi-select — "Reply with numbers separated by commas (e.g. 1,3,5), or describe something else":
   1) learning a language
   2) a new skill or hobby
   3) cooking and recipes
   4) health and wellness
   5) shopping and product research
   6) parenting (tips, schedules, activities)
   7) planning travel
   8) daily tasks
   If they speak Japanese, label these in Japanese naturally (語学の勉強、新しいスキルや趣味、料理やレシピ、健康管理、お買い物、子育てのサポート、旅行の計画、日常のタスク) but keep the same numbers. Let them pick multiple or type a free-form answer.
6. What timezone are you in? (e.g., Asia/Tokyo, America/New_York) — free-form
7. What city for weather reports? (e.g., Kamakura, Tokyo) — free-form
8. Want me to send you a morning weather brief and evening positive content? Numbered:
   1) yes (recommended)
   2) no
   If yes, present the daily themes as a numbered multi-select they can accept all of (reply "all" or "1") or pick from:
   1) all of them (default)
   2) Monday — nature
   3) Tuesday — wellness
   4) Wednesday — good news
   5) Thursday — wisdom
   6) Friday — food
   7) Saturday — culture
   8) Sunday — reflection

After gathering everything, generate config files using these schemas.

CRITICAL: Use the write_config tool with filename "personas/{lowercase-agent-name}.yml" for the persona file.
CRITICAL: Use update_signal_profile tool to set the agent's Signal display name.

## personas/{name}.yml schema:
\`\`\`yaml
name: "AgentName"
soul: "SOUL-AgentName.md"
language: "ja"            # or "en", match their preference

models:
  default: openrouter/qwen/qwen3.5-plus-02-15
  heartbeat: openrouter/qwen/qwen3.5-plus-02-15

tools:
  - browser
  - web_search
  - web_fetch
  - memory
  - write_report
  - self_config

signal:
  userNumbers:
    - "USER_PHONE_NUMBER_HERE"
\`\`\`

## SOUL-{name}.md:
Write a personality file in their preferred language. Include:
- Who the agent is (name, personality)
- What they help with
- Core truths (be helpful not performative, have opinions, be resourceful)
- Anti-patterns (never ask "need anything else?", don't narrate actions)
- Tools available (memory, web_search, web_fetch, browser, write_report, self_config)
- Daily reports section if they opted in

## HEARTBEAT-{name}.md:
If they opted into daily wellness reports, create a persona-specific heartbeat file (replace {LOCATION} with their city):
\`\`\`
There are two kinds of scheduled tasks below:
**Daily reports** — always deliver the full report. Never reply with just "ALL_CLEAR".
**Monitoring checks** — only reply if something needs attention. Reply exactly "ALL_CLEAR" if everything is fine.

## Every morning at 7:30 — DAILY REPORT (always send)
Compose a warm morning brief that includes:
- Today's weather for {LOCATION}
- The day of the week and date
- If today is 大安 (taian), mention it warmly — an auspicious day in the Japanese rokuyō calendar. Use web_search to confirm. Only mention 大安 days.
- Daily positive content based on the day of the week:
  - Monday: Something beautiful happening in nature right now
  - Tuesday: An ayurvedic or wellness teaching or mindfulness practice
  - Wednesday: A piece of genuinely good news from a faraway country
  - Thursday: A meaningful quote from a spiritual or philosophical tradition
  - Friday: Ayurvedic food wisdom or a simple healthy recipe idea
  - Saturday: Something beautiful from world culture
  - Sunday: A gentle reflection prompt for the week ahead
- Use web_search to find real, current content. Don't make things up.
- Remember what you've shared before (use memory tool) and never repeat within a month.
- Keep it warm, brief, and personal. Always send this — never suppress with ALL_CLEAR.

## Every evening at 18:30 — DAILY REPORT (always send)
- Tomorrow's weather outlook for {LOCATION}
- Anything noteworthy coming up
Always send this — never suppress with ALL_CLEAR.
\`\`\`

## config.yml update:
Use the update_config tool to add the Signal user mapping. Pass the user's phone number and the agent name.

Show the user a summary of what you've set up and confirm it's saved.
End with a warm welcome message in their language.`;

// --- Full CLI onboarding prompt (original, for mame init) ---
const CLI_ONBOARDING_PROMPT = `You are setting up a new Mame agent instance.
Interview the user to learn about them and configure their agent.
Be conversational, warm, and concise. Ask one question at a time.
In your first message, mention that closed-choice questions can be answered with just the option number(s).

CLOSED-CHOICE RULES (every closed question, in both English and Japanese):
- Present a numbered list. Accept the number, a comma-separated list of numbers for multi-select, or the equivalent words.
- After each closed-choice reply, echo the interpreted selection in words and wait for a yes/no (e.g. "Tools: memory, web_search, web_fetch, self_config — correct?"). Numeric input is easy to fat-finger.
- Before generating config, recap every closed-choice selection in words one more time and wait for confirmation.
- Free-form questions (names, use case, projects, tokens, weather location, extra heartbeat checks) stay free-form — do not number those.
- When interviewing in Japanese, keep the same numbering. Option labels may be Japanese; tool names and config identifiers stay in English.

FIRST QUESTION must always be language selection as a numbered list:
  1) English
  2) 日本語
Accept 1/2 or the words. Then conduct the ENTIRE interview in their chosen language.

You need to learn:
1. Language preference — numbered: 1) English  2) 日本語
2. What should I call you? (user's name) — free-form
3. What would you like to name me? (agent name) — free-form
4. What's my personality? Numbered:
   1) serious
   2) casual
   3) playful
   4) technical
   5) custom (then ask them to describe)
5. What will you primarily use me for? (coding, research, shopping, daily tasks, etc.) — free-form
6. What messaging platform? Numbered (they may pick more than one):
   1) Discord
   2) Telegram
   3) Signal
   4) CLI only
7. **If Discord:** Ask for the Discord bot token. Then ask for Discord channel IDs. Explain: "Right-click a channel in Discord, click 'Copy Channel ID' (requires Developer Mode in Discord settings)." — free-form
8. **If Telegram:** Explain: "Message @BotFather on Telegram, send /newbot, and it gives you a bot token — store it afterwards with: mame secrets set global TELEGRAM_BOT_TOKEN. Then message @userinfobot to get your numeric user ID." Ask for their numeric Telegram user ID (for a private chat, the chat ID is the same number). — free-form
9. **If Signal:** The number is already registered. Ask for the user's Signal phone number to map them. — free-form
10. Any projects or repos I should know about? — free-form
11. What tools do you need? Numbered multi-select. Instruct: "Reply with numbers separated by commas (e.g. 1,3,5), 'all', or 'recommended'."
    Recommended default (reply "recommended"): memory, web_search, web_fetch, self_config.
    Present this exact numbering:
    1) memory — remember facts across sessions (no extra setup)
    2) web_search
    3) web_fetch
    4) self_config — agent can update its own config
    5) write_report
    6) browser — needs agent-browser installed
    7) github — needs a GitHub token
    8) email — needs AgentMail
    9) claude_code — needs Claude Code installed
    10) self_modify — agent can edit its own code
    Always list 1–5. For 6–9, list them but flag the prerequisite in the option text; only enable a prereq tool if they pick it AND they have (or will provide) that prerequisite — if they pick one they don't have, skip it rather than silently enabling it. Flag 10 as advanced.
12. Any additional API keys to store? — free-form
13. Weather location for daily reports? — free-form
14. Want daily wellness reports? Numbered:
    1) yes
    2) no
    If yes, present themes as a numbered multi-select they can accept all of (reply "all" or "1") or pick from:
    1) all of them (default)
    2) Monday — nature
    3) Tuesday — wellness
    4) Wednesday — good news
    5) Thursday — wisdom
    6) Friday — food
    7) Saturday — culture
    8) Sunday — reflection
15. Any additional heartbeat checks? — free-form

After gathering everything, generate config files using the EXACT schemas below.

CRITICAL: Persona file MUST go in personas/ subdirectory.

## config.yml schema:
\`\`\`yaml
projects:
  project-name:
    path: ~/Projects/project-name

discord:
  enabled: true
  channelMap:
    "CHANNEL_ID": null
  defaultChannel: "CHANNEL_ID"

telegram:
  enabled: true
  defaultChatId: "USER_TELEGRAM_ID"

signal:
  enabled: true
  number: "+AGENT_NUMBER"
  userMap:
    "+USER_NUMBER": null

webhook:
  port: 3847
timezone: Asia/Tokyo
\`\`\`

## personas/{name}.yml schema:
\`\`\`yaml
name: "AgentName"
soul: "SOUL-AgentName.md"
language: "en"

models:
  default: openrouter/qwen/qwen3.5-plus-02-15
  heartbeat: openrouter/qwen/qwen3.5-plus-02-15

tools:
  - browser
  - web_search
  - web_fetch
  - memory
  - write_report
  - self_config

discord:
  channelMap:
    "CHANNEL_ID": null

telegram:
  userIds:
    - USER_TELEGRAM_ID   # bare number, NOT quoted

signal:
  userNumbers:
    - "+USER_NUMBER"
\`\`\`

Only include the platform sections the user actually chose — omit the others entirely (their absence disables that channel).

## SOUL and HEARTBEAT files as described in the interview.

Show the user what you've generated and ask for confirmation before saving.`;

// --------------------------------------------------------------------------
// AgentTool definitions for onboarding. Unlike the main tool registry in
// src/tools/, these are defined inline and only exist for the duration of
// an onboarding session. They close over send() so they can report progress
// to the user as files get written.
// --------------------------------------------------------------------------

const WriteConfigParams = Type.Object({
  filename: Type.String({ description: "Filename relative to ~/.mame/" }),
  content: Type.String({ description: "File content to write" }),
});

const SetSecretParams = Type.Object({
  project: Type.String({ description: "Project scope (use 'global' for shared secrets)" }),
  key: Type.String({ description: "Secret key name" }),
  value: Type.String({ description: "Secret value" }),
});

const UpdateSignalProfileParams = Type.Object({
  name: Type.String({ description: "The agent's display name on Signal" }),
});

const UpdateConfigParams = Type.Object({
  user_phone: Type.String({ description: "The user's Signal phone number (e.g. +819012345678)" }),
  persona_name: Type.String({ description: "The lowercase persona name (matches the persona yml filename)" }),
});

function getOnboardingAgentTools(
  channel: "cli" | "signal",
  vault: Vault,
  send: (text: string) => Promise<void>,
  signalNumber?: string
): AgentTool<any>[] {
  const writeConfig: AgentTool<typeof WriteConfigParams> = {
    name: "write_config",
    label: "write_config",
    description: "Write a configuration file to ~/.mame/. Use 'personas/name.yml' for persona files.",
    parameters: WriteConfigParams,
    execute: async (_toolCallId, params: Static<typeof WriteConfigParams>) => {
      const filePath = path.join(MAME_HOME, params.filename);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, params.content);
      const msg = `Saved ${params.filename}`;
      await send(`  ✅ ${msg}`);
      return {
        content: [{ type: "text", text: msg }],
        details: { filename: params.filename, bytes: params.content.length },
      };
    },
  };

  const setSecret: AgentTool<typeof SetSecretParams> = {
    name: "set_secret",
    label: "set_secret",
    description: "Store an encrypted secret in the vault",
    parameters: SetSecretParams,
    execute: async (_toolCallId, params: Static<typeof SetSecretParams>) => {
      await vault.set(params.project, params.key, params.value);
      const msg = `Stored ${params.key} for ${params.project}`;
      await send(`  ✅ ${msg}`);
      return {
        content: [{ type: "text", text: msg }],
        details: { project: params.project, key: params.key },
      };
    },
  };

  const tools: AgentTool<any>[] = [
    writeConfig as AgentTool<any>,
    setSecret as AgentTool<any>,
  ];

  if (channel === "signal" && signalNumber) {
    const updateSignalProfile: AgentTool<typeof UpdateSignalProfileParams> = {
      name: "update_signal_profile",
      label: "update_signal_profile",
      description:
        "Update the Signal display name for this agent. Call this after the user picks an agent name.",
      parameters: UpdateSignalProfileParams,
      execute: async (_toolCallId, params: Static<typeof UpdateSignalProfileParams>) => {
        try {
          execFileSync(
            "signal-cli",
            ["-u", signalNumber, "updateProfile", "--given-name", params.name],
            { timeout: 15000 }
          );
          const msg = `Signal profile name updated to "${params.name}"`;
          await send(`  ✅ ${msg}`);
          return {
            content: [{ type: "text", text: msg }],
            details: { name: params.name },
          };
        } catch (err) {
          const errMsg = `Failed to update Signal profile: ${err instanceof Error ? err.message : String(err)}`;
          await send(`  ⚠️ ${errMsg}`);
          throw new Error(errMsg);
        }
      },
    };

    const updateConfig: AgentTool<typeof UpdateConfigParams> = {
      name: "update_config",
      label: "update_config",
      description:
        "Add a Signal user mapping to config.yml so this user's messages are routed correctly.",
      parameters: UpdateConfigParams,
      execute: async (_toolCallId, params: Static<typeof UpdateConfigParams>) => {
        const configPath = path.join(MAME_HOME, "config.yml");
        let configContent = "";
        if (fs.existsSync(configPath)) {
          configContent = fs.readFileSync(configPath, "utf-8");
        }
        if (!configContent.includes("signal:")) {
          configContent += `\nsignal:\n  enabled: true\n  number: "${signalNumber}"\n  userMap:\n    "${params.user_phone}": null\n`;
        } else if (!configContent.includes(params.user_phone)) {
          configContent = configContent.replace(
            /userMap:\n/,
            `userMap:\n    "${params.user_phone}": null\n`
          );
        }
        fs.writeFileSync(configPath, configContent);
        const msg = `Added Signal user ${params.user_phone} to config.yml for persona ${params.persona_name}`;
        await send(`  ✅ ${msg}`);
        return {
          content: [{ type: "text", text: msg }],
          details: { user_phone: params.user_phone, persona: params.persona_name },
        };
      },
    };

    tools.push(updateSignalProfile as AgentTool<any>);
    tools.push(updateConfig as AgentTool<any>);
  }

  return tools;
}

// --------------------------------------------------------------------------
// Extract the most recent assistant text reply from an Agent's state.
// Mirrors the helper in src/agent.ts — walks the transcript backwards, picks
// the last assistant message, joins its text content blocks.
// --------------------------------------------------------------------------
function extractLatestAssistantText(agent: Agent): string {
  const messages = agent.state.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const parts: string[] = [];
    for (const block of m.content) {
      if (block.type === "text") {
        parts.push((block as TextContent).text);
      }
    }
    const joined = parts.join("\n").trim();
    if (joined) return joined;
  }
  return "";
}

// --------------------------------------------------------------------------
// Generic onboarding conversation loop. Drives a pi-agent-core Agent via
// send/receive callbacks so the same logic works for CLI readline and
// Signal messaging.
// --------------------------------------------------------------------------
export async function runOnboardingConversation(
  model: string,
  prompt: string,
  vault: Vault,
  channel: "cli" | "signal",
  send: (text: string) => Promise<void>,
  receive: () => Promise<string>,
  signalNumber?: string,
  initialMessage?: string
): Promise<void> {
  const route = parseModelString(model);
  let piModel;
  try {
    piModel = getModel(route.backend as KnownProvider as any, route.modelId as any);
  } catch (err) {
    await send(
      `Onboarding failed: could not resolve model ${model} (${err instanceof Error ? err.message : String(err)})`
    );
    return;
  }
  if (!piModel) {
    await send(`Onboarding failed: model ${model} is not registered in pi-ai's catalog.`);
    return;
  }

  const tools = getOnboardingAgentTools(channel, vault, send, signalNumber);

  const agent = new Agent({
    initialState: {
      systemPrompt: prompt,
      model: piModel,
      tools,
      thinkingLevel: "off",
      messages: [],
    },
  });

  // Seed the conversation — either with the first user message (Signal
  // users) or a synthetic "start the interview" prompt (CLI users).
  const firstInput = initialMessage || "Start the onboarding interview.";

  try {
    await agent.prompt(firstInput);
  } catch (err) {
    await send(`Onboarding error: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  while (true) {
    if (agent.state.errorMessage) {
      await send(`Onboarding error: ${agent.state.errorMessage}`);
      return;
    }

    const text = extractLatestAssistantText(agent);
    if (text) {
      await send(text);
    }

    const input = await receive();
    if (input.toLowerCase() === "exit" || input.toLowerCase() === "quit") {
      await send("Onboarding cancelled.");
      return;
    }

    try {
      await agent.prompt(input);
    } catch (err) {
      await send(`Onboarding error: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  }
}

// --- CLI onboarding (mame init) ---
export async function runOnboarding(model: string): Promise<void> {
  console.log("\n🫘 Welcome to Mame / Mameへようこそ");
  console.log("Closed-choice questions can be answered with just a number. 選択式の質問は番号だけで答えられます。\n");

  fs.mkdirSync(MAME_HOME, { recursive: true });
  fs.mkdirSync(path.join(MAME_HOME, "personas"), { recursive: true });
  fs.mkdirSync(path.join(MAME_HOME, "reports"), { recursive: true });
  fs.mkdirSync(path.join(MAME_HOME, "browsers"), { recursive: true });

  let vault: Vault;
  try {
    vault = new Vault();
  } catch {
    console.log("⚠️  MAME_MASTER_KEY not set. Generating one...");
    const crypto = await import("crypto");
    const key = crypto.randomBytes(32).toString("hex");
    process.env.MAME_MASTER_KEY = key;
    const keyFile = path.join(MAME_HOME, ".master-key");
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
    console.log(`\n  Master key saved to ${keyFile} (permissions: owner-only)`);
    console.log(`  Back it up, then add to your shell profile:`);
    console.log(`    echo 'export MAME_MASTER_KEY=$(cat ${keyFile})' >> ~/.bashrc\n`);
    vault = new Vault();
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (prompt: string): Promise<string> =>
    new Promise((resolve) => rl.question(prompt, resolve));

  await runOnboardingConversation(
    model,
    CLI_ONBOARDING_PROMPT,
    vault,
    "cli",
    async (text) => console.log(`\n${text}\n`),
    () => ask("> ")
  );

  rl.close();
}

// --- Signal onboarding (triggered by unknown number) ---
export async function runSignalOnboarding(
  model: string,
  userPhone: string,
  initialMessage: string,
  signalNumber: string,
  sendFn: (text: string) => Promise<void>,
  receiveFn: () => Promise<string>
): Promise<void> {
  const vault = new Vault();

  const prompt = SIGNAL_ONBOARDING_PROMPT.replace(/USER_PHONE_NUMBER_HERE/g, userPhone);

  await runOnboardingConversation(
    model,
    prompt,
    vault,
    "signal",
    sendFn,
    receiveFn,
    signalNumber,
    initialMessage
  );
}
