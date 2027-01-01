// Bridge's session frame, kept for the moment Claude Code compacts.
//
// The frame (memories, taste and team rules, the capability contract) rides at
// the head of a user message, so a compaction summarizes it away. Bridge owes
// it again to the next message the person sends, but a compaction in the middle
// of a long turn leaves the rest of that turn without the rules. The SDK runs
// `SessionStart` hooks with source "compact" right after the boundary, and what
// they return is put in front of the model before it goes on.

const FRAME = /^<bridge-session-context schema="1">\n([\s\S]*)\n<\/bridge-session-context>$/;
// What a returned thread missed is history once told; the summary keeps it.
const TOLD_ONCE = "conversation_since_you_left";

/** The frame without its told-once section, or null when `text` is no frame. */
export function standingFrame(text) {
  const body = FRAME.exec(typeof text === "string" ? text : "")?.[1];
  if (body === undefined) return null;
  let sections;
  try { sections = JSON.parse(body)?.sections; } catch { return null; }
  if (!Array.isArray(sections)) return null;
  const standing = sections.filter((section) => section?.name !== TOLD_ONCE);
  if (standing.length === 0) return null;
  if (standing.length === sections.length) return text;
  return `<bridge-session-context schema="1">\n${JSON.stringify({ sections: standing })}\n</bridge-session-context>`;
}

export function createSessionFrame() {
  let held = null;
  // The frame the hook already put back since the last compaction.
  let restored = null;
  return {
    /**
     * Keep the frame this conversation already holds. A process that resumed
     * the conversation never saw the message that carried it.
     */
    hold(text) {
      held = standingFrame(text) ?? held;
    },
    /** Remember the frame in this message, and drop a copy the hook delivered. */
    observe(blocks) {
      // Bridge puts its frame first; the same tags typed by a person come after
      // or alone, and are never taken for Bridge's own words.
      const frame = blocks.length > 1 && blocks[0]?.type === "text" ? standingFrame(blocks[0].text) : null;
      if (frame === null) return blocks;
      held = frame;
      const repeat = restored !== null && restored === blocks[0].text;
      restored = null;
      return repeat ? blocks.slice(1) : blocks;
    },
    hook: async (input = {}) => {
      // A subagent has its own context and was never handed the frame.
      if (input.source !== "compact" || input.agent_id || held === null) return { continue: true };
      restored = held;
      return { continue: true, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: held } };
    },
  };
}
