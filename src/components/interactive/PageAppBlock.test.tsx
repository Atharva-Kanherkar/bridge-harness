// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./InteractiveBlock", () => ({
  InteractiveBlock: () => <div data-frame="" />,
}));

const api = vi.hoisted(() => ({
  openPageAppBlock: vi.fn(),
  getPersonalAppOpen: vi.fn(),
  closePersonalAppSurface: vi.fn(),
  callPersonalAppTool: vi.fn(),
}));
vi.mock("../../api", () => ({ bridgeApi: api }));

const { PageAppBlock, SNAPSHOT_ON, SNAPSHOT_OFF } = await import("./PageAppBlock");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  for (const fn of Object.values(api)) fn.mockReset();
  api.closePersonalAppSurface.mockResolvedValue({ closed: true });
  let opens = 0;
  api.openPageAppBlock.mockImplementation(async (params: { snapshot?: boolean }) => ({
    openId: `open-${++opens}`,
    appId: "triage",
    version: 1,
    contentHash: "h",
    snapshot: params.snapshot ?? stored,
  }));
  api.getPersonalAppOpen.mockImplementation(async ({ openId }: { openId: string }) => ({
    openId,
    appId: "triage",
    name: "Triage",
    intent: "Sort",
    version: 1,
    harness: "claude",
    server: "linear",
    reads: ["list_issues"],
    writes: ["update_issue"],
    contentHash: "h",
    viewHtml: "<p>board</p>",
  }));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

let stored = false;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

function render(appId = "triage") {
  act(() => {
    root.render(<PageAppBlock pageId="page" blockId="board" appId={appId} theme="dark" />);
  });
}

describe("the author's app block in their page", () => {
  it("keeps the include-my-data choice on this Mac and never in the page", async () => {
    stored = true;
    render();
    await flush();
    expect(api.openPageAppBlock).toHaveBeenLastCalledWith({ pageId: "page", blockId: "board", appId: "triage" });
    expect(container.textContent).toContain(SNAPSHOT_ON);
    const box = container.querySelector('[role="checkbox"]') as HTMLElement;
    expect(box.getAttribute("aria-checked")).toBe("true");

    act(() => box.click());
    await flush();
    expect(api.openPageAppBlock).toHaveBeenLastCalledWith({ pageId: "page", blockId: "board", appId: "triage", snapshot: false });
    expect(container.textContent).toContain(SNAPSHOT_OFF);
    stored = false;
  });

  it("closes an open that lands after the block went", async () => {
    let opened!: (value: unknown) => void;
    api.openPageAppBlock.mockReturnValueOnce(new Promise(resolve => { opened = resolve; }));
    render();
    act(() => root.unmount());
    await act(async () => opened({ openId: "late", appId: "triage", version: 1, contentHash: "h", snapshot: false }));
    await flush();
    expect(api.closePersonalAppSurface).toHaveBeenCalledWith("late");
    expect(api.getPersonalAppOpen).not.toHaveBeenCalled();
    root = createRoot(container);
  });

  it("opens one block at a time in the order asked, so an open from a block that went never lands after the next", async () => {
    let first!: (value: unknown) => void;
    api.openPageAppBlock.mockReturnValueOnce(new Promise(resolve => { first = resolve; }));
    render();
    await flush();
    // The block remounts (the page reopened) while its first open is in flight.
    act(() => root.unmount());
    root = createRoot(container);
    render();
    await flush();
    expect(api.openPageAppBlock).toHaveBeenCalledTimes(1);
    await act(async () => first({ openId: "open-old", appId: "triage", version: 1, contentHash: "h", snapshot: true }));
    await flush();
    expect(api.openPageAppBlock).toHaveBeenCalledTimes(2);
    expect(api.closePersonalAppSurface).toHaveBeenCalledWith("open-old");
    expect(api.getPersonalAppOpen).toHaveBeenCalledTimes(1);
    expect(api.getPersonalAppOpen).toHaveBeenLastCalledWith({ openId: "open-1", contentHash: "h" });
  });
});
