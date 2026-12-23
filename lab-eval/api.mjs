// A model API that answers at once, so what is left is Bridge and the agent.
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const log = process.argv[3];
const sse = (res, rows) => { res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); for (const [e, d] of rows) res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`); res.end(); };
const json = (res, body, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
let n = 0;
createServer((req, res) => {
  const parts = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(parts); const path = req.url.split("?")[0];
    let body = {}; try { body = JSON.parse(raw); } catch {}
    appendFileSync(log, JSON.stringify({ t: Date.now(), m: req.method, path, bytes: raw.length, model: body.model, stream: body.stream }) + "\n");
    const id = `x${++n}`;
    if (path.endsWith("/count_tokens")) return json(res, { input_tokens: Math.ceil(raw.length / 4) });
    if (path.endsWith("/messages")) {
      const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      const msg = { id: `msg_${id}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage };
      if (!body.stream) return json(res, { ...msg, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
      return sse(res, [
        ["message_start", { type: "message_start", message: msg }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }],
      ]);
    }
    if (path.endsWith("/responses")) {
      const item = { id: `m_${id}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
      const done = { id: `r_${id}`, object: "response", status: "completed", model: body.model, output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 11 } };
      return sse(res, [
        ["response.created", { type: "response.created", response: { ...done, status: "in_progress", output: [] } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
        ["response.completed", { type: "response.completed", response: done }],
      ]);
    }
    json(res, { data: [], object: "list" }, path.endsWith("/models") ? 200 : 404);
  });
}).listen(Number(process.argv[2]), "127.0.0.1");
