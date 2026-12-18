export function createTurnTiming(boot, now = () => performance.now()) {
  let pendingBoot = boot;
  let turn = null;

  const at = () => Math.round(now() - turn.received);
  const once = (name) => {
    if (turn && turn.marks[name] === undefined) turn.marks[name] = at();
  };

  return {
    userFrame() {
      if (!turn) turn = { received: now(), marks: {}, requests: 0 };
    },
    observe(message) {
      if (!turn) return;
      if (message?.type === "system" && message.subtype === "init") once("initMs");
      if (message?.type === "system" && message.subtype === "status" && message.status === "requesting") {
        once("requestingMs");
        turn.requests += 1;
      }
      if (message?.type === "stream_event") {
        const type = message.event?.type;
        if (type === "message_start") once("firstByteMs");
        if (type === "content_block_start") once("firstBlockMs");
        if (type === "content_block_delta") once("firstDeltaMs");
        if (type === "content_block_start" && message.event?.content_block?.type === "text") once("firstTextBlockMs");
      }
      if (message?.type === "assistant") once("firstAssistantMs");
    },
    finish() {
      if (!turn) return null;
      const frame = {
        type: "system",
        subtype: "bridge_timing",
        turn: { ...turn.marks, resultMs: at(), requests: turn.requests },
        ...(pendingBoot ? { boot: pendingBoot } : {}),
      };
      pendingBoot = null;
      turn = null;
      return frame;
    },
  };
}
