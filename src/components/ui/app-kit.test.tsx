// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseMenuItem, menuItems, openMenuItem } from "@/testing/controls";
import { FilterMenu } from "./filter-menu";
import { ListRow } from "./list-row";
import { ResultBar } from "./undo-bar";
import { MoreMenu } from "./more-menu";
import { SearchReveal } from "./search-reveal";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const draw = (node: ReactNode) => { act(() => root.render(node)); };
const named = (name: string) => host.querySelector<HTMLElement>(`[aria-label="${name}"]`);
const press = (key: string, target: Element) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const type = (field: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("MoreMenu", () => {
  it("lists the actions it was given, skips the ones that do not apply, and rules off the destructive one", async () => {
    const remove = vi.fn();
    const offered = false;
    draw(<MoreMenu label="More for Notes" actions={[{ label: "Duplicate", onSelect: () => {} }, offered && { label: "Publish", onSelect: () => {} }, { label: "Delete", destructive: true, onSelect: remove }]} />);
    await openMenuItem(host, "More for Notes", "Delete");
    expect(menuItems().map(item => item.textContent)).toEqual(["Duplicate", "Delete"]);
    expect(document.querySelectorAll("[role='menu'] [role='separator']")).toHaveLength(1);
    await chooseMenuItem(host, "More for Notes", "Delete");
    expect(remove).toHaveBeenCalledOnce();
    expect(menuItems()).toEqual([]);
  });

  it("is not there when nothing applies", () => {
    draw(<MoreMenu label="More" actions={[null, false, undefined]} />);
    expect(host.querySelector("button")).toBeNull();
  });

  it("shows whether a setting is on", async () => {
    draw(<MoreMenu label="More" actions={[{ label: "Watch", checked: true, onSelect: () => {} }]} />);
    const item = await openMenuItem(host, "More", "Watch");
    expect(item?.getAttribute("role")).toBe("menuitemcheckbox");
    expect(item?.getAttribute("aria-checked")).toBe("true");
  });
});

describe("FilterMenu", () => {
  it("says what is showing, and reports only a change", async () => {
    const onChange = vi.fn();
    draw(<FilterMenu label="Filter runs" value="all" onChange={onChange} options={[{ value: "all", label: "All" }, { value: "failed", label: "Failed" }]} />);
    expect(named("Filter runs: All")?.textContent).toBe("All");
    await chooseMenuItem(host, "Filter runs", "All");
    expect(onChange).not.toHaveBeenCalled();
    await chooseMenuItem(host, "Filter runs", "Failed");
    expect(onChange).toHaveBeenCalledWith("failed");
  });
});

describe("SearchReveal", () => {
  function List() {
    const [query, setQuery] = useState("");
    return <><SearchReveal label="Search runs" value={query} onChange={setQuery} /><output>{query}</output>{query && <ClearFilters onClick={() => setQuery("")} />}</>;
  }
  // oxlint-disable-next-line bridge/no-raw-controls -- stands for a button elsewhere on the screen
  const ClearFilters = ({ onClick }: { onClick: () => void }) => <button type="button" aria-label="Clear filters" onClick={onClick} />;
  const field = () => host.querySelector<HTMLInputElement>("input");

  it("opens into a focused field and gives focus back on Escape", () => {
    draw(<List />);
    expect(field()).toBeNull();
    act(() => { named("Search runs")!.click(); });
    expect(document.activeElement).toBe(field());
    type(field()!, "ship");
    expect(host.querySelector("output")?.textContent).toBe("ship");
    press("Escape", field()!);
    expect(field()).toBeNull();
    expect(host.querySelector("output")?.textContent).toBe("");
    expect(document.activeElement).toBe(named("Search runs"));
  });

  it("stays open while it is typed empty, and folds when something else clears it", () => {
    draw(<List />);
    act(() => { named("Search runs")!.click(); });
    type(field()!, "a");
    type(field()!, "");
    expect(field()).not.toBeNull();
    type(field()!, "a");
    act(() => { named("Clear filters")!.click(); });
    expect(field()).toBeNull();
  });
});

describe("ResultBar", () => {
  it("announces a failure as an alert and anything else as a status, and can be dismissed", () => {
    const onDismiss = vi.fn();
    draw(<ResultBar message="Returned to history." onDismiss={onDismiss} />);
    expect(host.querySelector('[role="status"]')!.textContent).toBe("Returned to history.");
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click());
    expect(onDismiss).toHaveBeenCalledOnce();
    draw(<ResultBar failed message="Database unavailable" onDismiss={onDismiss} />);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Database unavailable");
  });
});

describe("ListRow", () => {
  it("opens from one button that carries the row's name and whether it is the current one", () => {
    const onOpen = vi.fn();
    draw(<ListRow title="Nightly check" description="Codex" current onOpen={onOpen} />);
    const open = host.querySelector("button")!;
    expect(open.textContent).toBe("Nightly check");
    expect(open.getAttribute("aria-current")).toBe("true");
    expect(host.querySelectorAll("[aria-current]")).toHaveLength(1);
    act(() => open.click());
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("puts the detail beside the title when compact", () => {
    draw(<ListRow density="compact" title="Nightly check" description="Codex" />);
    const title = host.querySelector('[data-slot="list-row-title"]')!;
    expect(title.parentElement!.parentElement!.className).toContain("flex");
    expect(title.parentElement!.nextElementSibling!.textContent).toBe("Codex");
  });

  it("draws no button and no chevron when there is nothing to open", () => {
    draw(<ListRow title="Nightly check" />);
    expect(host.querySelector("button, svg")).toBeNull();
  });
});
