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
    root.render(<PageAppBlock pageId="page" blockId="board" appId={appId} consent={null} theme="dark" />);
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
});
