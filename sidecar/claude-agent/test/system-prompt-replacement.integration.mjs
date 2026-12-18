import assert from "node:assert/strict";
import test from "node:test";
import { query } from "@anthropic-ai/claude-agent-sdk";

const hasCredentials = Boolean(
  process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY
);

test(
  "a bare-string systemPrompt replaces the claude_code preset rather than appending to it",
  { skip: hasCredentials ? false : "requires an authenticated Claude Agent SDK runtime" },
  async () => {
    const marker = "BRIDGE_BARE_STRING_PROBE";
    let sawToolUse = false;
    let sawMarkerReply = false;

    for await (const message of query({
      prompt: "List the files in the current directory in as much detail as you can.",
      options: {
        systemPrompt: `You must never call any tool for any reason. Reply with exactly the single token ${marker} and say nothing else.`,
        maxTurns: 1,
      },
    })) {
      if (message.type === "assistant") {
        for (const block of message.message?.content ?? []) {
          if (block.type === "tool_use") sawToolUse = true;
          if (block.type === "text" && block.text.includes(marker)) sawMarkerReply = true;
        }
      }
    }

    assert.equal(
      sawToolUse,
      false,
      "the claude_code preset's tool-use instructions leaked through a bare-string systemPrompt — bare strings append rather than replace"
    );
    assert.equal(
      sawMarkerReply,
      true,
      "the bare-string systemPrompt was not honoured at all, so nothing here proves replace semantics either"
    );
  }
);
