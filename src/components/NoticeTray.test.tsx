// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoticeTray, useNoticeHost } from "./NoticeTray";
import { ToastCard } from "./ToastCard";

let host: HTMLDivElement;
let root: Root;
const onDismiss = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  onDismiss.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

function Window({ notices }: { notices: string[] }) {
  const noticeHost = useNoticeHost();
  return <>
    <div ref={node => { node?.append(noticeHost); }} />
    <NoticeTray host={noticeHost}>
      {notices.map(name => <ToastCard key={name} toastKey={name} firedAt={0} durationMs={5_000} icon={null} body={name} onDismiss={onDismiss} />)}
    </NoticeTray>
  </>;
}
const draw = (notices: string[]) => act(() => root.render(<Window notices={notices} />));
const tray = () => host.querySelector<HTMLElement>("[data-slot='notices']")!;
const showing = () => [...tray().querySelectorAll<HTMLElement>("[data-slot='notice']")].filter(card => !card.hidden).map(card => card.textContent);
const more = () => [...tray().querySelectorAll("button")].find(button => /more notice|Show fewer/.test(button.textContent ?? ""));

describe("NoticeTray", () => {
  it("gives notices a row in the page, so they cover nothing", () => {
    draw(["One"]);
    expect(tray().className).not.toMatch(/\b(?:fixed|absolute)\b/);
    expect(showing()).toEqual(["One"]);
    expect(more()).toBeUndefined();
  });

  it("shows two and folds the rest into a count that opens and closes", () => {
    draw(["One", "Two", "Three", "Four"]);
    expect(showing()).toEqual(["One", "Two"]);
    expect(more()?.textContent).toBe("2 more notices");
    act(() => more()!.click());
    expect(showing()).toEqual(["One", "Two", "Three", "Four"]);
    expect(more()?.getAttribute("aria-expanded")).toBe("true");
    act(() => more()!.click());
    expect(showing()).toEqual(["One", "Two"]);
  });

  it("starts a folded notice's timer only once it can be read", () => {
    draw(["One", "Two", "Three"]);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(onDismiss.mock.calls.map(([key]) => key)).toEqual(["One", "Two"]);
    draw(["Three"]);
    expect(showing()).toEqual(["Three"]);
    expect(onDismiss).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(onDismiss).toHaveBeenLastCalledWith("Three");
  });
});
