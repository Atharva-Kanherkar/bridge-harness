// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteOutline } from "./NoteOutline";

let host: HTMLDivElement;
let root: Root;
const scrollTo = vi.fn();

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  scrollTo.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function Page({ html, hidden = false, copy = false }: { html: string; hidden?: boolean; copy?: boolean }) {
  const sheet = useRef<HTMLDivElement>(null);
  return <main style={{ overflowY: "auto" }} ref={element => { if (element) element.scrollTo = scrollTo as never; }}>
    <div ref={sheet}>
      <NoteOutline area={sheet} />
      <div hidden={hidden}>
        {copy
          ? <div className="note-md"><div className="md" dangerouslySetInnerHTML={{ __html: html }} /></div>
          : <div className="note-editor" dangerouslySetInnerHTML={{ __html: html }} />}
      </div>
      <section><h3>Backlinks</h3></section>
    </div>
  </main>;
}

const THREE = "<h2>First</h2><p>a</p><h3>Detail</h3><p>b</p><h2>Second</h2>";
const nav = () => host.querySelector('nav[aria-label="On this page"]');
const entries = () => Array.from(nav()?.querySelectorAll("button") ?? []);
const active = () => nav()?.querySelector('[aria-current="location"]')?.textContent;
const settle = () => act(async () => { await new Promise(done => requestAnimationFrame(() => setTimeout(done, 0))); });

/** Where each heading sits, as if the page had been laid out. */
function place(tops: Record<string, number>) {
  for (const heading of host.querySelectorAll<HTMLElement>(".note-editor > *")) {
    const top = tops[heading.textContent ?? ""];
    if (top !== undefined) heading.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 0, right: 0, width: 0, height: 20, x: 0, y: top, toJSON: () => ({}) });
  }
}

describe("NoteOutline", () => {
  it.each([false, true])("lists the page's own headings, not the sections around it (read-only: %s)", copy => {
    act(() => root.render(<Page html={THREE} copy={copy} />));
    expect(entries().map(entry => entry.textContent)).toEqual(["First", "Detail", "Second"]);
  });

  it("stays away when the page has fewer than three headings, or is not showing", () => {
    act(() => root.render(<Page html="<h2>First</h2><h2>Second</h2><h2> </h2>" />));
    expect(nav()).toBeNull();
    act(() => root.render(<Page html={THREE} hidden />));
    expect(nav()).toBeNull();
  });

  it("follows headings as they are typed", async () => {
    act(() => root.render(<Page html={THREE} />));
    host.querySelector(".note-editor h2")!.textContent = "Renamed";
    await settle();
    expect(entries()[0].textContent).toBe("Renamed");
  });

  it("marks the heading being read as the page scrolls", async () => {
    act(() => root.render(<Page html={THREE} />));
    place({ First: 300, Detail: 760, Second: 1400 });
    host.querySelector("main")!.dispatchEvent(new Event("scroll"));
    await settle();
    expect(active()).toBe("First");
    place({ First: -400, Detail: 60, Second: 700 });
    host.querySelector("main")!.dispatchEvent(new Event("scroll"));
    await settle();
    expect(active()).toBe("Detail");
  });

  it("scrolls only the page to a clicked heading, and keeps it marked until the reader scrolls", async () => {
    act(() => root.render(<Page html={THREE} />));
    place({ First: -400, Detail: 60, Second: 700 });
    act(() => entries()[2].click());
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 668 }));
    // The page is too short to bring it to the top, so it is still low down.
    host.querySelector("main")!.dispatchEvent(new Event("scroll"));
    await settle();
    expect(active()).toBe("Second");
    host.querySelector("main")!.dispatchEvent(new Event("wheel"));
    host.querySelector("main")!.dispatchEvent(new Event("scroll"));
    await settle();
    expect(active()).toBe("Detail");
  });
});
