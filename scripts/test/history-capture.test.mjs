import { test } from "node:test";
import assert from "node:assert/strict";
import { HISTORY_METHOD, createHistoryCapture } from "../bench/chat-switch/history-capture.mjs";

const ask = (id, sessionId, cursor) => JSON.stringify({ jsonrpc: "2.0", id, method: HISTORY_METHOD, params: { sessionId, ...(cursor ? { cursor } : {}) } });
const page = (id, text = "") => JSON.stringify({ jsonrpc: "2.0", id, result: { entries: [text] } });
const refused = id => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "database is locked" } });

test("a page that landed before the click and was not read again is a hit", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "beta"));
  capture.received(page(1));
  const reused = capture.click("beta");
  capture.sent(ask(2, "beta", "c-10"));
  capture.received(page(2));
  assert.equal(reused(), true);
});

test("a page the app discarded, so the click read a second one, is a miss", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "beta"));
  capture.received(page(1, "x".repeat(2_000_000)));
  const reused = capture.click("beta");
  capture.sent(ask(2, "beta"));
  capture.received(page(2));
  assert.equal(reused(), false);
  assert.equal(capture.totals().reads, 2);
});

test("a refused read is a miss, with or without a second read", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "beta"));
  capture.received(refused(1));
  const reused = capture.click("beta");
  assert.equal(reused(), false);
  capture.sent(ask(2, "beta"));
  capture.received(page(2));
  assert.equal(reused(), false);
});

test("a read still out at the click, an older page, or another chat's page is a miss", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "alpha"));
  capture.received(page(1));
  capture.sent(ask(2, "beta", "c-10"));
  capture.received(page(2));
  capture.sent(ask(3, "beta"));
  const reused = capture.click("beta");
  capture.received(page(3));
  assert.equal(reused(), false);
});

test("answers are counted in UTF-8 bytes, and other frames are not counted", () => {
  const capture = createHistoryCapture();
  capture.sent(JSON.stringify({ id: 9, method: "sessions/list", params: {} }));
  capture.sent(ask(1, "beta"));
  capture.sent(ask(2, "beta"));
  const answer = page(1, "日本語");
  capture.received(page(9));
  capture.received("not json");
  capture.received(answer);
  assert.equal(Buffer.byteLength(answer, "utf8"), answer.length + 6);
  assert.deepEqual(capture.totals(), { reads: 2, mostAtOnce: 2, bytes: answer.length + 6 });
});
