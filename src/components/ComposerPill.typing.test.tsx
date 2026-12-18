// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerPill, type ComposerPillProps } from "./ComposerPill";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  act(() => { root = createRoot(container); });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const field = () => container.querySelector<HTMLTextAreaElement>("textarea")!;

function typeInto(text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(field(), text);
  field().setSelectionRange(text.length, text.length);
  field().dispatchEvent(new Event("input", { bubbles: true }));
}

const press = (key: string) => field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

function render(props: Partial<ComposerPillProps>) {
  act(() => root.render(<ComposerPill value="" onChange={() => {}} onSubmit={() => {}} {...props} />));
}

function Owner({ sent, keys }: { sent: (text: string) => void; keys?: (text: string, key: string) => void }) {
  const [value, setValue] = useState("");
  return <ComposerPill value={value} onChange={setValue} onSubmit={() => { sent(value); setValue(""); }} onKeyDown={event => keys?.(value, event.key)} />;
}

describe("ComposerPill typing", () => {
  it("sends the text in the box when Enter lands before the owner caught up", () => {
    const sent = vi.fn();
    act(() => root.render(<Owner sent={sent} />));
    act(() => {
      typeInto("ship it");
      press("Enter");
    });
    expect(sent.mock.calls).toEqual([["ship it"]]);
    expect(field().value).toBe("");
  });

  it("hands the owner the box's text before a menu key reaches it", () => {
    const keys = vi.fn();
    act(() => root.render(<Owner sent={() => {}} keys={keys} />));
    act(() => {
      typeInto("/rev");
      press("ArrowDown");
    });
    expect(keys.mock.calls).toEqual([["/rev", "ArrowDown"]]);
  });

  it("does not hand the owner anything for an ordinary key", () => {
    const onChange = vi.fn();
    render({ onChange });
    act(() => {
      typeInto("a");
      press("b");
    });
    expect(onChange.mock.calls).toEqual([["a"]]);
  });

  it("keeps newer typing when the owner echoes an older keystroke", () => {
    const onChange = vi.fn();
    render({ value: "", onChange });
    act(() => typeInto("a"));
    act(() => typeInto("ab"));
    render({ value: "a", onChange });
    expect(field().value).toBe("ab");
    render({ value: "ab", onChange });
    expect(field().value).toBe("ab");
  });

  it("takes the owner's own edit over the box", () => {
    render({ value: "" });
    act(() => typeInto("draft"));
    render({ value: "draft" });
    render({ value: "/review " });
    expect(field().value).toBe("/review ");
    act(() => typeInto("/review x"));
    render({ value: "" });
    expect(field().value).toBe("");
  });

  it("reports the caret only when it moved", () => {
    const onSelectionChange = vi.fn();
    render({ value: "hello", onSelectionChange });
    const caretAt = (at: number) => act(() => {
      field().setSelectionRange(at, at);
      field().dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft", bubbles: true }));
    });
    caretAt(2);
    caretAt(2);
    caretAt(4);
    expect(onSelectionChange.mock.calls).toEqual([[2, 2], [4, 4]]);
  });
});
