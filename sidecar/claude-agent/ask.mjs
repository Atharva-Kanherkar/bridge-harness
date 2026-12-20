export function createAskRelay(writeFrame) {
  let next = 0;
  let closed = false;
  const pending = new Map();
  return {
    ask(toolName, input, toolUseID) {
      if (closed) return Promise.resolve("deny");
      next += 1;
      const requestId = `wf-${next}`;
      return new Promise((resolve) => {
        pending.set(requestId, resolve);
        const frame = {
          type: "control_request",
          request_id: requestId,
          request: {
            subtype: "can_use_tool",
            tool_name: toolName,
            tool_input: input ?? {},
            ...(toolUseID ? { tool_use_id: toolUseID } : {}),
          },
        };
        Promise.resolve()
          .then(() => writeFrame(frame))
          .catch(() => {
            if (pending.delete(requestId)) resolve("deny");
          });
      });
    },
    resolve(frame) {
      const requestId = frame?.response?.request_id;
      const answer = pending.get(requestId);
      if (!answer) return false;
      pending.delete(requestId);
      answer(frame?.response?.response?.behavior === "allow" ? "allow" : "deny");
      return true;
    },
    denyPending() {
      for (const answer of pending.values()) answer("deny");
      pending.clear();
    },
    close() {
      closed = true;
      this.denyPending();
    },
    get pendingCount() {
      return pending.size;
    },
  };
}
