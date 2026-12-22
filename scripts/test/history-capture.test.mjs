import { test } from "node:test";
import assert from "node:assert/strict";
import { HISTORY_METHOD, createHistoryCapture } from "../bench/chat-switch/history-capture.mjs";

const ask = (id, sessionId, cursor) => JSON.stringify({ jsonrpc: "2.0", id, method: HISTORY_METHOD, params: { sessionId, ...(cursor ? { cursor } : {}) } });
const page = (id, text = "") => JSON.stringify({ jsonrpc: "2.0", id, result: { entries: [text] } });
const refused = id => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "database is locked" } });

const MISS = { reused: false, ready: false };

test("a page that landed before the click and was not read again is reused and ready", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "beta"));
  capture.received(page(1));
  const outcome = capture.click("beta");
  capture.sent(ask(2, "beta", "c-10"));
  capture.received(page(2));
  assert.deepEqual(outcome(), { reused: true, ready: true });
});

test("a page still out at the click is reused once it lands, but was not ready", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "beta"));
  const outcome = capture.click("beta");
  assert.deepEqual(outcome(), MISS);
  capture.received(page(1));
  assert.deepEqual(outcome(), { reused: true, ready: false });
});

test("a page the app discarded, so the click read a second one, is a miss", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "beta"));
  capture.received(page(1, "x".repeat(2_000_000)));
  const outcome = capture.click("beta");
  capture.sent(ask(2, "beta"));
  capture.received(page(2));
  assert.deepEqual(outcome(), MISS);
  assert.equal(capture.totals().reads, 2);
});

test("a refused read is a miss, before or after the click, with or without a second read", () => {
  for (const early of [true, false]) {
    const capture = createHistoryCapture();
    capture.sent(ask(1, "beta"));
    if (early) capture.received(refused(1));
    const outcome = capture.click("beta");
    if (!early) capture.received(refused(1));
    assert.deepEqual(outcome(), MISS);
    capture.sent(ask(2, "beta"));
    capture.received(page(2));
    assert.deepEqual(outcome(), MISS);
  }
});

test("the click's own read, an older page, or another chat's page is a miss", () => {
  const capture = createHistoryCapture();
  capture.sent(ask(1, "alpha"));
  capture.received(page(1));
  capture.sent(ask(2, "beta", "c-10"));
  capture.received(page(2));
  const outcome = capture.click("beta");
  capture.sent(ask(3, "beta"));
  capture.received(page(3));
  assert.deepEqual(outcome(), MISS);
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
