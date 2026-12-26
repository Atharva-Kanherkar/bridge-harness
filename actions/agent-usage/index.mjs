// Bridge agent usage: reads an agent's execution file at the end of a CI job
// and sends one `bridge.agent_run` OpenTelemetry log record with the run's
// model, tokens and cost to Bridge Cloud. It never prints the file, the key or
// the server's answer, and a failure only warns: telemetry never fails the job.

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const LOGS_PATH = "/v1/otlp/v1/logs";
const TIMEOUT_MS = 15_000;
/** Answers that say "later": sent again after their Retry-After, at most this often. */
const RETRIES = 2;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_WAIT_S = 15;

/** The SDK messages in an execution file: one JSON array, or one message a line. */
export function messagesOf(text) {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return trimmed.split("\n").flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  }
}

const whole = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/**
 * What a `codex exec --json` run used: the sum of its `turn.completed`
 * entries. Codex's input count includes the cached part and reports no model
 * or cost, so the model is left out and Bridge prices nothing it cannot.
 */
function codexSummaryOf(messages) {
  const turns = messages.filter((message) => message?.type === "turn.completed");
  if (turns.length === 0) return null;
  const sum = (field) => {
    let total = 0;
    for (const turn of turns) {
      const value = whole(turn.usage?.[field]);
      if (value === undefined) return undefined;
      total += value;
    }
    return total;
  };
  const input = sum("input_tokens");
  const cached = sum("cached_input_tokens");
  const written = sum("cache_write_input_tokens");
  return {
    input_tokens: input === undefined ? undefined : Math.max(0, input - (cached ?? 0) - (written ?? 0)),
    output_tokens: sum("output_tokens"),
    cache_read_tokens: cached,
    cache_creation_tokens: written,
    num_turns: turns.length,
  };
}

/**
 * What the run cost and used. Claude: the final `result` entry, and the
 * model from `system`/`init`. Codex: its `turn.completed` entries.
 */
export function summaryOf(messages, harness = "claude") {
  if (harness === "codex") return codexSummaryOf(messages);
  const result = messages.findLast((message) => message?.type === "result");
  if (!result) return null;
  const init = messages.find((message) => message?.type === "system" && message?.subtype === "init");
  const usage = result.usage ?? {};
  const cost = typeof result.total_cost_usd === "number" && Number.isFinite(result.total_cost_usd) && result.total_cost_usd >= 0 ? result.total_cost_usd : undefined;
  return {
    model: typeof init?.model === "string" ? init.model : undefined,
    input_tokens: whole(usage.input_tokens),
    output_tokens: whole(usage.output_tokens),
    cache_read_tokens: whole(usage.cache_read_input_tokens),
    cache_creation_tokens: whole(usage.cache_creation_input_tokens),
    cost_usd: cost,
    num_turns: whole(result.num_turns),
    duration_ms: whole(result.duration_ms),
  };
}

/** The logs URL for a Bridge Cloud address, or null when it is not https (or a local http test server). */
export function logsUrl(endpoint) {
  let url;
  try {
    url = new URL(endpoint.trim());
  } catch {
    return null;
  }
  const local = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (url.protocol !== "https:" && !local) return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/v1/logs")) url.pathname = path.endsWith("/v1/otlp") ? `${path}/v1/logs` : `${path}${LOGS_PATH}`;
  return url.toString();
}

function value(item) {
  if (typeof item === "string") return { stringValue: item };
  if (Number.isInteger(item)) return { intValue: String(item) };
  return { doubleValue: item };
}

/** One OTLP JSON logs request carrying the run. */
export function requestFor(summary, harness, github, nowMs) {
  const fields = {
    "event.name": "bridge.agent_run",
    harness: harness === "codex" ? "codex" : "claude",
    ...summary,
    "github.repository": github.GITHUB_REPOSITORY,
    "github.workflow": github.GITHUB_WORKFLOW,
    "github.run_id": github.GITHUB_RUN_ID,
    "github.run_attempt": github.GITHUB_RUN_ATTEMPT,
  };
  const attributes = Object.entries(fields)
    .filter(([, item]) => item !== undefined && item !== "")
    .map(([key, item]) => ({ key, value: value(item) }));
  return {
    resourceLogs: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "bridge-agent-usage" } }] },
        scopeLogs: [{ scope: { name: "bridge-agent-usage" }, logRecords: [{ timeUnixNano: `${BigInt(nowMs) * 1_000_000n}`, attributes }] }],
      },
    ],
  };
}

const input = (env, name) => (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();

/** Run the action. Answers the line it printed; the process always exits 0. */
export async function run({
  env = process.env,
  fetchImpl = fetch,
  read = (path) => readFile(path, "utf8"),
  log = console.log,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const warn = (message) => {
    const line = `::warning title=Bridge agent usage::${message}`;
    log(line);
    return line;
  };
  const file = input(env, "execution-file");
  const key = input(env, "ingest-key");
  const url = logsUrl(input(env, "endpoint"));
  if (!file || !key) return warn("Not sent: execution-file and ingest-key are required.");
  if (!url) return warn("Not sent: endpoint must be an https address.");
  const harness = input(env, "harness") === "codex" ? "codex" : "claude";
  let summary;
  try {
    summary = summaryOf(messagesOf(await read(file)), harness);
  } catch {
    return warn("Not sent: the execution file could not be read.");
  }
  if (!summary) return warn(`Not sent: the execution file has no ${harness === "codex" ? "turn.completed" : "result"} entry.`);
  // One body for every try: the record's time is in it, so Bridge stores a resend once.
  const body = JSON.stringify(requestFor(summary, harness, env, now()));
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // The answer is read and dropped: it is never printed.
      await response.arrayBuffer().catch(() => undefined);
    } catch {
      return warn("Not sent: Bridge could not be reached.");
    }
    if (response.ok) break;
    if (!RETRY_STATUSES.has(response.status) || attempt >= RETRIES) return warn(`Not sent: Bridge answered HTTP ${response.status}.`);
    const asked = Number(response.headers.get("retry-after"));
    await sleep(Math.min(Number.isFinite(asked) && asked > 0 ? asked : 5, MAX_WAIT_S) * 1000);
  }
  const line = "Bridge agent usage sent.";
  log(line);
  return line;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run().catch(() => console.log("::warning title=Bridge agent usage::Not sent."));
  process.exitCode = 0;
}
