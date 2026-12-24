// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { deliverAppshot, takeAppshots, useAppshotInbox } from "./appshotInbox";
import type { ComposerAttachment } from "./pasteAttachments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const shot = (id: string): ComposerAttachment => ({ id, mediaType: "text/plain", dataUri: "", window: { appName: "Terminal", bundleId: "com.apple.Terminal", windowTitle: id, text: "error" } });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  takeAppshots("new");
});

function Composer({ initial }: { initial: ComposerAttachment[] }) {
  const [attachments, setAttachments] = useState(initial);
  useAppshotInbox("new", arrived => setAttachments(current => [...current, ...arrived]));
  return <ul>{attachments.map(item => <li key={item.id}>{item.id}</li>)}</ul>;
}

function mount(initial: ComposerAttachment[] = []) {
  const host = document.createElement("div");
  root = createRoot(host);
  act(() => root!.render(<Composer initial={initial} />));
  return () => [...host.querySelectorAll("li")].map(item => item.textContent);
}

describe("useAppshotInbox", () => {
  it("keeps appshots that arrive before the composer mounts, in order", () => {
    deliverAppshot("new", shot("first"));
    deliverAppshot("new", shot("second"));
    const shown = mount();
    expect(shown()).toEqual(["first", "second"]);
    expect(takeAppshots("new")).toEqual([]);
  });

  it("adds to what the composer already holds", () => {
    const shown = mount([{ id: "pasted", mediaType: "image/png", dataUri: "data:image/png;base64,AA" }]);
    act(() => deliverAppshot("new", shot("later")));
    expect(shown()).toEqual(["pasted", "later"]);
  });

  it("holds an appshot for another composer until that one mounts", () => {
    const shown = mount();
    act(() => deliverAppshot("aside:side", shot("side")));
    expect(shown()).toEqual([]);
    expect(takeAppshots("aside:side").map(item => item.id)).toEqual(["side"]);
  });
});
