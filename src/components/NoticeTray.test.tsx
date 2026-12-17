// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LookProvider, type Look } from "@/components/ui/look";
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

function Window({ look, notices }: { look: Look; notices: string[] }) {
  const noticeHost = useNoticeHost();
  return <LookProvider look={look}>
    <div ref={node => { node?.append(noticeHost); }} />
    <NoticeTray host={noticeHost}>
      {notices.map(name => <ToastCard key={name} toastKey={name} firedAt={0} durationMs={5_000} icon={null} body={name} onDismiss={onDismiss} />)}
    </NoticeTray>
  </LookProvider>;
}
const draw = (look: Look, notices: string[]) => act(() => root.render(<Window look={look} notices={notices} />));
const tray = () => host.querySelector<HTMLElement>("[data-slot='notices']")!;
const showing = () => [...tray().querySelectorAll<HTMLElement>("[data-slot='notice']")].filter(card => !card.hidden).map(card => card.textContent);
const more = () => [...tray().querySelectorAll("button")].find(button => /more notice|Show fewer/.test(button.textContent ?? ""));

describe("NoticeTray", () => {
  it("gives an app's notices a row in the page, so they cover nothing", () => {
    draw("app", ["One"]);
    expect(tray().className).not.toMatch(/\b(?:fixed|absolute)\b/);
    expect(showing()).toEqual(["One"]);
    expect(more()).toBeUndefined();
  });

  it("shows two and folds the rest into a count that opens and closes", () => {
    draw("app", ["One", "Two", "Three", "Four"]);
    expect(showing()).toEqual(["One", "Two"]);
    expect(more()?.textContent).toBe("2 more notices");
    act(() => more()!.click());
    expect(showing()).toEqual(["One", "Two", "Three", "Four"]);
    expect(more()?.getAttribute("aria-expanded")).toBe("true");
    act(() => more()!.click());
    expect(showing()).toEqual(["One", "Two"]);
  });

  it("starts a folded notice's timer only once it can be read", () => {
    draw("app", ["One", "Two", "Three"]);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(onDismiss.mock.calls.map(([key]) => key)).toEqual(["One", "Two"]);
    draw("app", ["Three"]);
    expect(showing()).toEqual(["Three"]);
    expect(onDismiss).toHaveBeenCalledTimes(2);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(onDismiss).toHaveBeenLastCalledWith("Three");
  });

  it("does not restart a notice's timer when the person moves between a chat and an app", () => {
    draw("chat", ["One"]);
    act(() => { vi.advanceTimersByTime(3_000); });
    draw("app", ["One"]);
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(onDismiss).toHaveBeenCalledWith("One");
  });

  it("folds nothing in a chat", () => {
    draw("chat", ["One", "Two", "Three"]);
    expect(more()).toBeUndefined();
    expect(tray().textContent).toBe("OneTwoThree");
  });
});
