import assert from "node:assert/strict";
import test from "node:test";

import { logsUrl, messagesOf, requestFor, run, summaryOf } from "../index.mjs";

const EXECUTION = [
  { type: "system", subtype: "init", model: "claude-opus-5-5", session_id: "s" },
  { type: "assistant", message: { content: [{ type: "text", text: "secret plan" }] } },
  {
    type: "result",
    subtype: "success",
    total_cost_usd: 0.4213,
    num_turns: 7,
    duration_ms: 81234,
    usage: { input_tokens: 120, cache_creation_input_tokens: 3000, cache_read_input_tokens: 45000, output_tokens: 2100 },
  },
];

const ENV = {
  "INPUT_EXECUTION-FILE": "/tmp/execution.json",
  INPUT_ENDPOINT: "https://cloud.example.com",
  "INPUT_INGEST-KEY": "bik1.ik_000000000000000000000000.not-a-real-key-not-a-real-key-not-a-real",
  INPUT_HARNESS: "claude",
  GITHUB_REPOSITORY: "acme/widgets",
  GITHUB_WORKFLOW: "Claude review",
  GITHUB_RUN_ID: "9876543210",
  GITHUB_RUN_ATTEMPT: "2",
};

const attributesOf = (request) =>
  Object.fromEntries(request.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.map(({ key, value }) => [key, Object.values(value)[0]]));

test("reads a JSON array and JSON lines the same way", () => {
  const lines = EXECUTION.map((message) => JSON.stringify(message)).join("\n");
  assert.deepEqual(summaryOf(messagesOf(JSON.stringify(EXECUTION))), summaryOf(messagesOf(`${lines}\nnot json\n`)));
  assert.equal(summaryOf(messagesOf("")), null);
  assert.equal(summaryOf(messagesOf(JSON.stringify(EXECUTION.slice(0, 2)))), null);
});

test("the summary carries the model, tokens and cost and nothing from the conversation", () => {
  const summary = summaryOf(EXECUTION);
  assert.deepEqual(summary, {
    model: "claude-opus-5-5",
    input_tokens: 120,
    output_tokens: 2100,
    cache_read_tokens: 45000,
    cache_creation_tokens: 3000,
    cost_usd: 0.4213,
    num_turns: 7,
    duration_ms: 81234,
  });
  assert.ok(!JSON.stringify(requestFor(summary, "claude", ENV, 0)).includes("secret plan"));
});

test("bad numbers are left out rather than sent", () => {
  const summary = summaryOf([{ type: "result", total_cost_usd: -1, usage: { input_tokens: 1.5, output_tokens: "9" } }]);
  assert.equal(summary.cost_usd, undefined);
  assert.equal(summary.input_tokens, undefined);
  assert.equal(summary.output_tokens, undefined);
  const attributes = attributesOf(requestFor(summary, "claude", {}, 0));
  assert.deepEqual(Object.keys(attributes).sort(), ["event.name", "harness"]);
});

test("one bridge.agent_run record with the run's GitHub context", () => {
  const request = requestFor(summaryOf(EXECUTION), "codex", ENV, 1_700_000_000_123);
  const record = request.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.equal(record.timeUnixNano, "1700000000123000000");
  const attributes = attributesOf(request);
  assert.equal(attributes["event.name"], "bridge.agent_run");
  assert.equal(attributes.harness, "codex");
  assert.equal(attributes.input_tokens, "120");
  assert.equal(attributes.cost_usd, 0.4213);
  assert.equal(attributes["github.repository"], "acme/widgets");
  assert.equal(attributes["github.run_id"], "9876543210");
  assert.equal(attributes["github.run_attempt"], "2");
  assert.equal(attributesOf(requestFor(summaryOf(EXECUTION), "something", ENV, 0)).harness, "claude");
});

test("the endpoint resolves to the logs path once", () => {
  assert.equal(logsUrl("https://cloud.example.com"), "https://cloud.example.com/v1/otlp/v1/logs");
  assert.equal(logsUrl("https://cloud.example.com/"), "https://cloud.example.com/v1/otlp/v1/logs");
  assert.equal(logsUrl("https://cloud.example.com/v1/otlp"), "https://cloud.example.com/v1/otlp/v1/logs");
  assert.equal(logsUrl("https://cloud.example.com/v1/otlp/v1/logs"), "https://cloud.example.com/v1/otlp/v1/logs");
  assert.equal(logsUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787/v1/otlp/v1/logs");
  assert.equal(logsUrl("http://cloud.example.com"), null);
  assert.equal(logsUrl("not a url"), null);
});

function harness({ status = 200, body = "server said: key bik1.secret", fail = false, file = JSON.stringify(EXECUTION), env = ENV } = {}) {
  const logged = [];
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    if (fail) throw new Error("connect ECONNREFUSED");
    return new Response(body, { status });
  };
  const read = async () => {
    if (file === null) throw new Error("ENOENT: /tmp/execution.json");
    return file;
  };
  return { logged, sent, options: { env, fetchImpl, read, log: (line) => logged.push(line), now: () => 1_700_000_000_000 } };
}

test("sends the record with the key as a bearer token", async () => {
  const { logged, sent, options } = harness();
  assert.equal(await run(options), "Bridge agent usage sent.");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://cloud.example.com/v1/otlp/v1/logs");
  assert.equal(sent[0].init.headers.authorization, `Bearer ${ENV["INPUT_INGEST-KEY"]}`);
  assert.equal(sent[0].init.headers["content-type"], "application/json");
  assert.equal(attributesOf(JSON.parse(sent[0].init.body))["event.name"], "bridge.agent_run");
  assert.deepEqual(logged, ["Bridge agent usage sent."]);
});

test("a failure warns with the status only and never prints the key, file or answer", async () => {
  const cases = [
    [{ status: 401 }, "HTTP 401"],
    [{ status: 503 }, "HTTP 503"],
    [{ fail: true }, "could not be reached"],
    [{ file: null }, "could not be read"],
    [{ file: "[]" }, "no result entry"],
    [{ env: { ...ENV, "INPUT_INGEST-KEY": "" } }, "required"],
    [{ env: { ...ENV, INPUT_ENDPOINT: "http://cloud.example.com" } }, "https"],
  ];
  for (const [setup, expected] of cases) {
    const { logged, options } = harness(setup);
    const line = await run(options);
    assert.match(line, /^::warning title=Bridge agent usage::/);
    assert.ok(line.includes(expected), `${line} should mention ${expected}`);
    const printed = logged.join("\n");
    for (const secret of ["bik1.", "secret", "ECONNREFUSED", "ENOENT", "claude-opus-5-5", "execution.json"]) {
      assert.ok(!printed.includes(secret), `printed ${secret}: ${printed}`);
    }
  }
});
