export const CONNECTOR_WAIT_MS = 30_000;
const POLL_MS = 250;

export async function settleWorkflowConnectors(run, {
  granted = [],
  waitFor = [],
  timeoutMs = CONNECTOR_WAIT_MS,
  pollMs = POLL_MS,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const allowed = new Set(granted);
  const switchedOff = new Set();
  const deadline = now() + timeoutMs;
  let statuses = [];
  while (true) {
    try {
      statuses = (await run.mcpServerStatus()) ?? [];
    } catch {
      statuses = [];
    }
    for (const server of statuses) {
      const name = server?.name;
      if (typeof name !== "string" || allowed.has(name) || switchedOff.has(name) || server.status === "disabled") continue;
      switchedOff.add(name);
      try {
        await run.toggleMcpServer(name, false);
      } catch {
      }
    }
    const ready = waitFor.every((name) => statuses.some((server) => server?.name === name && server.status !== "pending"));
    if (ready) return { ready: true, statuses, switchedOff: [...switchedOff] };
    if (now() >= deadline) return { ready: false, statuses, switchedOff: [...switchedOff] };
    await sleep(pollMs);
  }
}

export function allConnected(waitFor, statuses) {
  return waitFor.every((name) => statuses.some((server) => server?.name === name && server.status === "connected"));
}

export function connectorUnavailableFrame(waitFor, statuses, sessionId) {
  const missing = waitFor
    .map((name) => ({ name, status: statuses.find((server) => server?.name === name)?.status ?? "not loaded" }))
    .filter((server) => server.status !== "connected");
  return {
    type: "result",
    subtype: "error_connector_unavailable",
    is_error: true,
    ...(sessionId ? { session_id: sessionId } : {}),
    result: `Not connected: ${missing.map((server) => `${server.name} (${server.status})`).join(", ")}. Reconnect it in Claude, then try again.`,
    connectors: missing,
  };
}
