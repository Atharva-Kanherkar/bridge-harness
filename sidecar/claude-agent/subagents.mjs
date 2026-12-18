export async function stopTaskFrame(run, frame) {
  if (typeof frame.task_id !== "string" || !frame.task_id.trim()) throw new Error(`${frame.type ?? "stop_task"} needs a task_id`);
  await run.stopTask(frame.task_id);
}

const STOP_FAILURE = { stop_task: "subagent_stop_failed", stop_background_task: "background_task_stop_failed" };

export function stopFrame(run, frame, writeFrame) {
  const subtype = STOP_FAILURE[frame.type];
  return stopTaskFrame(run, frame).catch(error => writeFrame({ type: "system", subtype, task_id: frame.task_id, error: error instanceof Error ? error.message : String(error) }));
}

export function withChildPermissions(options, permissions) {
  if (!options.canUseTool) options.canUseTool = permissions.canUseTool;
  return options;
}

export function sessionPermissionUpdates(suggestions) {
  if (!Array.isArray(suggestions)) return [];
  const updates = [];
  let rules = 0;
  for (const suggestion of suggestions) {
    if (!suggestion || typeof suggestion !== "object") continue;
    if (suggestion.type === "addRules" && Array.isArray(suggestion.rules)) {
      const allowed = [];
      for (const rule of suggestion.rules) {
        if (!rule || typeof rule.toolName !== "string" || !rule.toolName) continue;
        if (rules >= 100) break;
        allowed.push({
          toolName: rule.toolName,
          ...(typeof rule.ruleContent === "string" ? { ruleContent: rule.ruleContent } : {}),
        });
        rules += 1;
      }
      if (allowed.length) updates.push({ type: "addRules", rules: allowed, behavior: "allow", destination: "session" });
    } else if (suggestion.type === "addDirectories" && Array.isArray(suggestion.directories)) {
      const directories = suggestion.directories.filter((directory) => typeof directory === "string" && directory);
      if (directories.length) updates.push({ type: "addDirectories", directories, destination: "session" });
    }
  }
  return updates.slice(0, 32);
}

export const QUESTION_TOOL = "AskUserQuestion";

export function answeredQuestionInput(input, answer) {
  const answers = answer?.answers && typeof answer.answers === "object" && !Array.isArray(answer.answers)
    ? Object.fromEntries(Object.entries(answer.answers).filter(([, value]) => typeof value === "string"))
    : {};
  const annotations = answer?.annotations && typeof answer.annotations === "object" && !Array.isArray(answer.annotations) && Object.keys(answer.annotations).length
    ? answer.annotations
    : null;
  return { ...(input ?? {}), answers, ...(annotations ? { annotations } : {}) };
}

export function childPermissions(writeFrame, sessionId) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  const denyAll = (message) => {
    for (const [requestId, resolve] of pending) {
      pending.delete(requestId);
      resolve({ behavior: "deny", message });
    }
  };
  return {
    async canUseTool(toolName, input, options) {
      if (closed) return { behavior: "deny", message: "Permission channel closed." };
      const suggestions = Array.isArray(options.suggestions) ? options.suggestions : [];
      const allowSession = suggestions.length > 0;
      const requestId = `${options.agentID ? "child-permission" : "root-permission"}-${++nextId}`;
      return new Promise((resolve) => {
        const finish = result => {
          pending.delete(requestId);
          options.signal?.removeEventListener("abort", abort);
          resolve(result);
        };
        const abort = () => finish({ behavior: "deny", message: "Subagent permission cancelled." });
        pending.set(requestId, answer => {
          if (answer?.behavior !== "allow") return finish({ behavior: "deny", message: typeof answer?.message === "string" && answer.message ? answer.message : "Permission declined in Bridge." });
          if (toolName === QUESTION_TOOL) return finish({ behavior: "allow", updatedInput: answeredQuestionInput(input, answer) });
          const updatedPermissions = answer.decision === "acceptForSession"
            ? sessionPermissionUpdates(suggestions)
            : [];
          return finish({
            behavior: "allow",
            updatedInput: input,
            ...(updatedPermissions.length ? { updatedPermissions } : {}),
          });
        });
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) { abort(); return; }
        Promise.resolve(writeFrame({ type: "control_request", session_id: sessionId,
          request_id: requestId, request: { subtype: "can_use_tool",
            ...(options.agentID ? { agentID: options.agentID } : {}),
            allowSession, tool_use_id: options.toolUseID, tool_name: toolName, tool_input: input } })).catch(abort);
      });
    },
    respond(frame) {
      const response = frame?.response;
      const resolve = pending.get(response?.request_id);
      if (resolve) resolve(response.response);
    },
    close() { closed = true; denyAll("Permission channel closed."); },
  };
}
