import assert from "node:assert/strict";
import test from "node:test";

import { buildOptions } from "../options.mjs";
import { createSessionFrame, standingFrame } from "../session-frame.mjs";

const frameOf = (...sections) =>
  `<bridge-session-context schema="1">\n${JSON.stringify({ sections })}\n</bridge-session-context>`;
const memory = { name: "memory_packet", text: "No long dashes. \"Quoted\" and\nnew lines." };
const FRAME = frameOf(memory);
const text = (value) => ({ type: "text", text: value });
const context = (output) => output.hookSpecificOutput?.additionalContext;

test("a compaction puts the frame back, and the copy Bridge sends next is dropped once", async () => {
  const frame = createSessionFrame();
  assert.deepEqual(frame.observe([text(FRAME), text("go")]), [text(FRAME), text("go")]);
  assert.equal(context(await frame.hook({ source: "compact" })), FRAME);
  assert.deepEqual(frame.observe([text(FRAME), text("next")]), [text("next")]);
  assert.deepEqual(frame.observe([text(FRAME), text("later")]), [text(FRAME), text("later")]);
});

test("a process that resumed the conversation puts back the frame it was told of", async () => {
  const frame = createSessionFrame();
  frame.hold(FRAME);
  assert.deepEqual(frame.observe([text("go")]), [text("go")]);
  assert.equal(context(await frame.hook({ source: "compact" })), FRAME);
  frame.hold("no frame");
  frame.hold(undefined);
  assert.equal(context(await frame.hook({ source: "compact" })), FRAME);
});

test("every compaction puts it back, also with no message between them", async () => {
  const frame = createSessionFrame();
  frame.observe([text(FRAME), text("go")]);
  await frame.hook({ source: "compact" });
  assert.equal(context(await frame.hook({ source: "compact" })), FRAME);
});

test("a changed frame is delivered, and becomes the one a compaction puts back", async () => {
  const frame = createSessionFrame();
  frame.observe([text(FRAME), text("go")]);
  await frame.hook({ source: "compact" });
  const changed = frameOf({ ...memory, text: "New rule." });
  assert.deepEqual(frame.observe([text(changed), text("next")]), [text(changed), text("next")]);
  assert.equal(context(await frame.hook({ source: "compact" })), changed);
});

test("a start, a resume, a subagent and a chat without a frame get nothing", async () => {
  const frame = createSessionFrame();
  assert.equal(context(await frame.hook({ source: "compact" })), undefined);
  frame.observe([text(FRAME), text("go")]);
  assert.equal(context(await frame.hook({ source: "startup" })), undefined);
  assert.equal(context(await frame.hook({ source: "resume" })), undefined);
  assert.equal(context(await frame.hook({ source: "compact", agent_id: "a1" })), undefined);
});

test("what a returned thread missed is told once and not put back", () => {
  const missed = { name: "conversation_since_you_left", text: "They renamed it." };
  assert.equal(standingFrame(frameOf(memory, missed)), FRAME);
  assert.equal(standingFrame(frameOf(missed)), null);
});

test("a person who types the tags is not taken for Bridge", async () => {
  const frame = createSessionFrame();
  assert.deepEqual(frame.observe([text(FRAME)]), [text(FRAME)]);
  assert.deepEqual(frame.observe([text("hi"), text(FRAME)]), [text("hi"), text(FRAME)]);
  assert.equal(context(await frame.hook({ source: "compact" })), undefined);
});

test("a chat gets the hook; a run without the person does not", () => {
  const frame = createSessionFrame();
  const chat = buildOptions({ cwd: "/tmp" }, undefined, undefined, frame);
  assert.equal(chat.hooks.SessionStart[0].hooks[0], frame.hook);
  const briefing = buildOptions({ cwd: "/tmp", briefing: { budget: {}, allowedTools: [] } }, undefined, undefined, frame);
  assert.equal(briefing.hooks?.SessionStart, undefined);
});
