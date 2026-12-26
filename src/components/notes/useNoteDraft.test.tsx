// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { NoteEditResult } from "../../protocol/generated/protocol";
import type { NotePage } from "../../types";
import { AUTOSAVE_MS, useNoteDraft, type NoteDraft } from "./useNoteDraft";

const page = (markdown: string, seq: number) => ({ note: { id: "page-1" }, markdown, seq }) as unknown as NotePage;
const stored = (seq: number) => ({ seq, warnings: [] }) as unknown as NoteEditResult;
const PAGE = page("a\n", 1);
const onSaved = vi.fn();
const onError = vi.fn();
let draft: NoteDraft;
let root: Root;

function Editor() {
  const held = useNoteDraft(PAGE, onSaved, onError);
  useLayoutEffect(() => { draft = held; });
  return null;
}

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Editor />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  onSaved.mockReset();
  onError.mockReset();
});

const type = (text: string) => act(async () => draft.setText(text));
const arrives = (next: NotePage) => act(async () => draft.load(next));
const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(AUTOSAVE_MS); });

it("shows the newer page once the typing that held it back is undone", async () => {
  const edit = vi.spyOn(bridgeApi, "editNotePage");
  await type("typed\na\n");
  await arrives(page("a\nagent\n", 2));
  expect(draft.text).toBe("typed\na\n");
  expect(draft.changedUnderneath).toBe(true);
  await type("a\n");
  expect(draft).toMatchObject({ text: "a\nagent\n", status: "saved", changedUnderneath: false });
  await wait();
  expect(edit).not.toHaveBeenCalled();
});

it("ends a save on the newest page that arrived during it", async () => {
  let answer!: (read: NotePage) => void;
  vi.spyOn(bridgeApi, "editNotePage").mockResolvedValue(stored(2));
  vi.spyOn(bridgeApi, "readNotePage").mockReturnValue(new Promise(resolve => { answer = resolve; }));
  await type("typed\na\n");
  await wait();
  await arrives(page("typed\na\nagent\n", 3));
  expect(draft.text).toBe("typed\na\n");
  await act(async () => answer(page("typed\na\n", 2)));
  expect(draft).toMatchObject({ text: "typed\na\nagent\n", status: "saved" });
  expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ seq: 3 }));
});

it("reads a stored save back instead of sending its text again", async () => {
  const edit = vi.spyOn(bridgeApi, "editNotePage").mockResolvedValue(stored(2));
  const read = vi.spyOn(bridgeApi, "readNotePage").mockRejectedValueOnce(new Error("lost")).mockResolvedValue(page("typed\na\n", 2));
  await type("typed\na\n");
  await wait();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(draft.status).toBe("unsaved");
  await wait();
  expect(read).toHaveBeenCalledTimes(2);
  expect(edit).toHaveBeenCalledTimes(1);
  expect(draft).toMatchObject({ text: "typed\na\n", status: "saved" });
});

it("sends only what was typed after a stored save, from the version read back", async () => {
  const edit = vi.spyOn(bridgeApi, "editNotePage").mockResolvedValue(stored(2));
  vi.spyOn(bridgeApi, "readNotePage").mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce(page("typed\na\nagent\n", 3)).mockResolvedValue(page("typed\nmore\na\nagent\n", 4));
  await type("typed\na\n");
  await wait();
  await type("typed\nmore\na\n");
  await wait();
  await wait();
  expect(edit.mock.calls.map(([sent]) => [sent.text, sent.baseSeq])).toEqual([["typed\na\n", 1], ["typed\nmore\na\nagent\n", 3]]);
  expect(draft).toMatchObject({ text: "typed\nmore\na\nagent\n", status: "saved" });
});

it("leaves the page without sending a stored save again", async () => {
  const edit = vi.spyOn(bridgeApi, "editNotePage").mockResolvedValue(stored(2));
  vi.spyOn(bridgeApi, "readNotePage").mockRejectedValueOnce(new Error("lost")).mockResolvedValue(page("typed\na\n", 2));
  await type("typed\na\n");
  await wait();
  await act(async () => root.unmount());
  await wait();
  expect(edit).toHaveBeenCalledTimes(1);
});
