// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublishedAppBlock } from "../../protocol/generated/protocol";
import type { AppHooks } from "./appHost";

const frames: AppHooks[] = [];
vi.mock("./InteractiveBlock", () => ({
  InteractiveBlock: ({ app }: { app: AppHooks }) => {
    frames.push(app);
    return <div data-frame="" />;
  },
}));

const api = vi.hoisted(() => ({
  getArtifactAppConnection: vi.fn(),
  approveArtifactAppConnection: vi.fn(),
  callArtifactAppTool: vi.fn(),
  closePersonalAppSurface: vi.fn(),
}));
vi.mock("../../api", () => ({ bridgeApi: api }));

const { ReaderAppBlock, UNAVAILABLE } = await import("./ReaderAppBlock");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  frames.length = 0;
  for (const fn of Object.values(api)) fn.mockReset();
  api.closePersonalAppSurface.mockResolvedValue({ closed: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const claude = { harness: "claude", server: "linear" };

function block(hash: string, kept = true): PublishedAppBlock {
  return {
    blockId: "board",
    appId: "triage",
    version: 1,
    blockContentHash: hash,
    name: "Triage",
    intent: "Sort",
    server: "linear",
    reads: ["list_issues"],
    writes: ["update_issue"],
    viewHtml: "<p>board</p>",
    snapshot: kept ? { at: "2026-12-18T10:00:00.000Z", calls: [{ tool: "list_issues", arguments: {}, result: { content: [{ type: "text", text: "kept" }] } }] } : undefined,
  };
}

function render(app: PublishedAppBlock | undefined, artifactId = "art") {
  act(() => {
    root.render(<ReaderAppBlock artifactId={artifactId} pageId="page" blockId="board" block={app} theme="dark" />);
  });
}

const button = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent?.startsWith(label))!;

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const latestFrame = () => frames.at(-1)!;

describe("someone else's app block in Bridge", () => {
  it("runs nothing live until the reader allows this exact block, showing the author's kept reads meanwhile", async () => {
    api.getArtifactAppConnection.mockResolvedValue({ kind: "needsApproval", connections: [claude] });
    api.approveArtifactAppConnection.mockResolvedValue({ openId: "open-1", connection: claude });
    api.callArtifactAppTool.mockResolvedValue({ kind: "result", result: { content: [{ type: "text", text: "live" }] } });
    render(block("h1"));
    await flush();
    expect(api.getArtifactAppConnection).toHaveBeenCalledWith({ artifactId: "art", blockId: "board", blockContentHash: "h1" });
    expect(container.textContent).toContain("Nothing runs until you allow it");
    expect(container.textContent).toContain("As of");
    await expect(latestFrame().callTool("list_issues", {})).resolves.toMatchObject({ content: [{ text: "kept" }] });
    await expect(latestFrame().callTool("update_issue", {})).rejects.toThrow("connectors_bridge_only");
    expect(api.callArtifactAppTool).not.toHaveBeenCalled();

    const allow = [...container.querySelectorAll("button")].find(button => button.textContent?.startsWith("Allow"))!;
    await act(async () => allow.click());
    await flush();
    expect(api.approveArtifactAppConnection).toHaveBeenCalledWith({ artifactId: "art", blockId: "board", blockContentHash: "h1", connection: claude });
    expect(container.textContent).toContain("Live through your Claude Code connection");
    expect(container.textContent).not.toContain("As of");
    await expect(latestFrame().callTool("list_issues", { team: "core" })).resolves.toMatchObject({ content: [{ text: "live" }] });
    expect(api.callArtifactAppTool).toHaveBeenCalledWith({ openId: "open-1", blockContentHash: "h1", tool: "list_issues", arguments: { team: "core" }, approvalToken: undefined });
  });

  it("asks again when the block changes", async () => {
    api.getArtifactAppConnection.mockResolvedValueOnce({ kind: "approved", openId: "open-1", connection: claude });
    render(block("h1"));
    await flush();
    expect(container.textContent).toContain("Live through");
    api.getArtifactAppConnection.mockResolvedValueOnce({ kind: "needsApproval", connections: [claude] });
    render(block("h2"));
    await flush();
    expect(api.getArtifactAppConnection).toHaveBeenLastCalledWith({ artifactId: "art", blockId: "board", blockContentHash: "h2" });
    expect(container.textContent).toContain("Nothing runs until you allow it");
  });

  it("says when the reader has no connection, and when the app is gone", async () => {
    api.getArtifactAppConnection.mockResolvedValue({ kind: "notConnected", server: "linear" });
    render(block("h1", false));
    await flush();
    expect(container.textContent).toContain("Connect linear");
    expect(container.textContent).not.toContain("As of");
    render(undefined);
    expect(container.textContent).toContain(UNAVAILABLE);
  });

  it("closes an approval that comes back after the block changed, and its open when the block goes", async () => {
    api.getArtifactAppConnection.mockResolvedValue({ kind: "needsApproval", connections: [claude] });
    let approved!: (value: unknown) => void;
    api.approveArtifactAppConnection.mockReturnValueOnce(new Promise(resolve => { approved = resolve; }));
    render(block("h1"));
    await flush();
    await act(async () => button("Allow").click());
    // The editor republished: a new block, asked again.
    render(block("h2"));
    await flush();
    await act(async () => approved({ openId: "open-old", connection: claude }));
    await flush();
    expect(api.closePersonalAppSurface).toHaveBeenCalledWith("open-old");
    expect(container.textContent).toContain("Nothing runs until you allow it");
    expect(container.textContent).not.toContain("Live through");

    api.getArtifactAppConnection.mockResolvedValue({ kind: "approved", openId: "open-2", connection: claude });
    render(block("h2"), "other-art");
    await flush();
    expect(container.textContent).toContain("Live through");
    act(() => root.unmount());
    expect(api.closePersonalAppSurface).toHaveBeenCalledWith("open-2");
    root = createRoot(container);
  });

  it("lets the reader change connection, closing the open it had", async () => {
    const codex = { harness: "codex", server: "linear" };
    api.getArtifactAppConnection.mockResolvedValueOnce({ kind: "approved", openId: "open-1", connection: claude });
    api.getArtifactAppConnection.mockResolvedValueOnce({ kind: "needsApproval", connections: [claude, codex] });
    render(block("h1"));
    await flush();
    await act(async () => button("Change connection").click());
    await flush();
    expect(api.closePersonalAppSurface).toHaveBeenCalledWith("open-1");
    expect(api.getArtifactAppConnection).toHaveBeenLastCalledWith({ artifactId: "art", blockId: "board", blockContentHash: "h1", ask: true });
    expect(container.textContent).toContain("Nothing runs until you allow it");
  });
});
