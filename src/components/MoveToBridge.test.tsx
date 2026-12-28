// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { ImportJob } from "../protocol/generated/protocol";
import { ImportHarnessSection } from "./ImportHarnessSection";

if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];

async function flush() {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

function button(container: HTMLElement, label: string) {
  const result = [...container.querySelectorAll("button")].find(item => item.textContent?.trim().startsWith(label));
  if (!result) throw new Error(`Button ${label} was not rendered: ${container.textContent}`);
  return result as HTMLButtonElement;
}

const job = (fields: Partial<ImportJob>): ImportJob => ({
  jobId: "job-1", tool: "claude_code", status: "running", total: 0, processed: 0, imported: 0,
  alreadyInBridge: 0, changed: 0, failed: 0, leftOut: 0, notCarried: [], errors: [],
  startedAt: "2026-11-19T10:00:00Z", updatedAt: "2026-11-19T10:00:00Z", ...fields,
});

describe("MoveToBridge", () => {
  let container: HTMLDivElement;
  let root: Root;
  let emit: (job: ImportJob) => void;
  let unlisten: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    unlisten = vi.fn();
    vi.spyOn(bridgeApi, "onImportProgress").mockImplementation(async handler => { emit = handler; return unlisten; });
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({});
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    container.remove();
  });

  const render = async () => {
    await act(async () => { root.render(<ImportHarnessSection onError={error => { throw new Error(error); }} />); await flush(); });
  };
  // Counts glide to each new value over 450 ms; wait for them to land.
  const send = async (next: ImportJob) => {
    await act(async () => { emit(next); await flush(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 600)); });
  };

  const openReport = async (tool: string) => {
    await act(async () => { section(tool).querySelector("button")!.click(); await flush(); });
    await act(async () => { button(document.body, "Last import report").click(); await flush(); });
    return document.querySelector<HTMLElement>("[data-import-report]")!;
  };
  const close = async () => { await act(async () => { button(document.body, "Done").click(); await flush(); }); };
  const section = (tool: string) => container.querySelector(`[data-import-tool="${tool}"]`) as HTMLElement;

  it("gives every tool its own section, with its mark and, where Bridge can import it, its own button", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Found on this Mac");
    expect(text).not.toContain("Review");
    const tools = [...container.querySelectorAll("[data-import-tool]")].map(item => item.getAttribute("data-import-tool"));
    expect(tools).toEqual(["claude_code", "codex", "opencode", "conductor", "t3code", "orca", "superset"]);
    expect(section("claude_code").textContent).toContain("3 chats in 1 project · 1 setup item");
    for (const tool of tools) {
      const source = section(tool!);
      expect(source.querySelector("[data-tool-mark] img, [data-tool-mark] svg")).toBeTruthy();
      expect(button(source, "Import").disabled).toBe(false);
    }
    await act(async () => { section("t3code").querySelector("button")!.click(); await flush(); });
    expect(document.body.textContent).toContain("T3 Code's own copy when that is gone");
  });

  it("rescans, separates absent apps and hides empty workspace actions", async () => {
    const data = await bridgeApi.detectImportSources();
    await render();
    data.sources.find(s => s.tool === "conductor")!.counts.workspaces = 0;
    data.sources.find(s => s.tool === "orca")!.installed = false;
    vi.spyOn(bridgeApi, "detectImportSources").mockResolvedValue(data);
    await act(async () => { button(container, "Scan again").click(); await flush(); });
    expect(container.textContent).toContain("Not found on this Mac");
    expect(section("orca").querySelector("img")).toBeTruthy();
    expect(section("orca").querySelector("[data-import-action]")).toBeNull();
    expect(section("conductor").textContent).toContain("No workspaces to import");
    expect(section("conductor").querySelector("[data-import-action]")).toBeNull();
  });

  it("each tool keeps its own last import", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ jobs: [
      job({ jobId: "c", tool: "codex", status: "done", total: 7, processed: 7, imported: 7, finishedAt: "2026-11-20T10:00:00Z" }),
      job({ jobId: "a", tool: "claude_code", status: "done", total: 5, processed: 5, imported: 5, finishedAt: "2026-11-19T10:00:00Z" }),
    ] });
    await render();
    expect((await openReport("claude_code")).querySelector("[data-import-result='imported']")?.textContent).toBe("5");
    await close();
    expect((await openReport("codex")).querySelector("[data-import-result='imported']")?.textContent).toBe("7");
    expect(button(section("claude_code"), "Import again").disabled).toBe(false);
    expect(button(section("codex"), "Import again").disabled).toBe(false);
  });

  it("starts the import in the background and shows its progress live", async () => {
    const start = vi.spyOn(bridgeApi, "startImport").mockResolvedValue(job({}));
    await render();

    await act(async () => { button(container, "Import").click(); await flush(); });

    expect(start).toHaveBeenCalledWith("claude_code");
    expect(container.textContent).toContain("Finding your chats");
    expect(button(section("claude_code"), "Import").disabled).toBe(true);
    expect(button(section("claude_code"), "Import").getAttribute("aria-busy")).toBe("true");
    expect(button(section("codex"), "Import").disabled).toBe(true);
    expect(section("codex").querySelector("[aria-label='Import progress']")).toBeNull();

    await send(job({ total: 400, processed: 100, imported: 90, alreadyInBridge: 10, currentProject: "/Users/you/work/invoice-app", updatedAt: "2026-11-19T10:00:05Z" }));
    const bar = container.querySelector("[role='progressbar']")!;
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
    expect(container.textContent).toContain("100 of 400");
    expect(container.textContent).toContain("90 came over");
    expect(container.textContent).toContain("10 already in Bridge");
    expect(container.textContent).toContain("Now reading …/work/invoice-app");
    expect(container.textContent).toContain("You can leave this page or close the window");
  });

  it("draws the Claude Code transfer, with the time left", async () => {
    vi.spyOn(bridgeApi, "startImport").mockResolvedValue(job({}));
    await render();
    await act(async () => { button(container, "Import").click(); await flush(); });
    await send(job({ total: 400, processed: 100, imported: 100, startedAt: new Date(Date.now() - 20_000).toISOString(), updatedAt: "2026-11-19T10:00:05Z" }));

    const stage = container.querySelector("[data-transfer]")!;
    expect(stage.querySelector("[data-harness=claude]")).toBeTruthy();
    expect(container.querySelector("[data-import-time-left]")?.textContent).toBe("Less than a minute left");
  });

  it("shows the Codex mark during a Codex import", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ job: job({ tool: "codex", total: 40, processed: 10, imported: 10, updatedAt: "2026-11-19T10:00:03Z" }) });
    await render();
    expect(section("claude_code").querySelector("[data-transfer]")).toBeNull();
    const stage = container.querySelector("[data-transfer]")!;
    expect(stage.querySelector("[data-harness='codex']")).not.toBeNull();
  });

  it("imports OpenCode from OpenCode's own section, drawn from OpenCode's tile", async () => {
    const start = vi.spyOn(bridgeApi, "startImport").mockResolvedValue(job({ tool: "opencode" }));
    await render();

    await act(async () => { button(section("opencode"), "Import").click(); await flush(); });

    expect(start).toHaveBeenCalledWith("opencode");
    expect(button(section("opencode"), "Import").getAttribute("aria-busy")).toBe("true");
    expect(button(section("claude_code"), "Import").disabled).toBe(true);
    await send(job({ tool: "opencode", total: 30, processed: 10, imported: 10, updatedAt: "2026-11-19T10:00:05Z" }));
    const stage = container.querySelector("[data-transfer]")!;
    expect(stage.querySelector("[data-harness='opencode']")).not.toBeNull();
    expect(section("claude_code").querySelector("[data-transfer]")).toBeNull();
  });

  it("imports Conductor's workspaces and says the archived ones were left out", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ jobs: [
      job({ jobId: "w", tool: "conductor", status: "done", total: 6, processed: 6, imported: 4, alreadyInBridge: 0, leftOut: 1, notCarried: [{ text: "workspaces on a detached HEAD, which need a branch first", count: 1 }], finishedAt: "2026-11-20T10:00:00Z" }),
    ] });
    await render();
    const conductor = await openReport("conductor");
    expect(conductor.querySelector("[data-import-result='imported']")?.textContent).toBe("4");
    expect(conductor.textContent).toContain("Archived in Conductor, left out");
    expect(conductor.textContent).not.toContain("Background runs left out");
    expect(conductor.textContent).toContain("so Conductor keeps working with them");
    expect(conductor.textContent).toContain("need a branch first");
  });

  it("imports T3 Code's threads and worktrees and counts the workspaces", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ jobs: [
      job({ jobId: "t", tool: "t3code", status: "done", total: 6, processed: 6, imported: 5, alreadyInBridge: 1, workspaces: 2, notCarried: [{ text: "pins: Bridge has no pinned chats yet", count: 1 }], finishedAt: "2026-11-20T10:00:00Z" }),
    ] });
    await render();
    const t3 = await openReport("t3code");
    expect(t3.querySelector("[data-import-result='imported']")?.textContent).toBe("5");
    expect(t3.querySelector("[data-import-result='workspaces']")?.textContent).toBe("2");
    expect(t3.textContent).toContain("so T3 Code keeps working with them");
    expect(t3.textContent).toContain("pins: Bridge has no pinned chats yet");
    expect(section("conductor").querySelector("[data-import-result='workspaces']")).toBeNull();
  });

  it("imports Orca's chats, worktrees and runs and says what did not come over", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ jobs: [
      job({ jobId: "o", tool: "orca", status: "done", total: 4, processed: 4, imported: 4, workspaces: 2, notCarried: [{ text: "chats with pi, which Bridge does not run", count: 1 }], finishedAt: "2026-11-23T10:00:00Z" }),
    ] });
    await render();
    const orca = await openReport("orca");
    expect(orca.querySelector("[data-import-result='imported']")?.textContent).toBe("4");
    expect(orca.querySelector("[data-import-result='workspaces']")?.textContent).toBe("2");
    expect(orca.textContent).toContain("workers under the chat that led it");
    expect(orca.textContent).toContain("so Orca keeps working with them");
    expect(orca.textContent).toContain("chats with pi, which Bridge does not run");
  });

  it("imports Superset's chats, workspaces and agent configurations and says what did not come over", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ jobs: [
      job({ jobId: "s", tool: "superset", status: "done", total: 5, processed: 5, imported: 5, workspaces: 1, notCarried: [{ text: "terminal sessions with amp, which Bridge does not run", count: 1 }], finishedAt: "2026-11-23T10:00:00Z" }),
    ] });
    await render();
    const superset = await openReport("superset");
    expect(superset.querySelector("[data-import-result='imported']")?.textContent).toBe("5");
    expect(superset.querySelector("[data-import-result='workspaces']")?.textContent).toBe("1");
    expect(superset.textContent).toContain("so Superset keeps working with them");
    expect(superset.textContent).toContain("Your agent configurations came over switched off, without their secret values");
    expect(superset.textContent).toContain("terminal sessions with amp, which Bridge does not run");
  });

  it("offers a report when the import ends", async () => {
    vi.spyOn(bridgeApi, "startImport").mockResolvedValue(job({}));
    await render();
    await act(async () => { button(container, "Import").click(); await flush(); });
    await send(job({ status: "done", total: 4, processed: 4, imported: 4, updatedAt: "2026-11-19T10:09:00Z", finishedAt: "2026-11-19T10:09:00Z" }));

    const stage = container.querySelector("[data-transfer]")!;
    expect(stage.getAttribute("data-transfer")).toBe("done");
  });

  it("shows what came over, what was left out and what did not come over when it ends", async () => {
    vi.spyOn(bridgeApi, "startImport").mockResolvedValue(job({}));
    await render();
    await act(async () => { button(container, "Import").click(); await flush(); });

    await send(job({
      status: "done", total: 400, processed: 400, imported: 380, alreadyInBridge: 15, failed: 1, leftOut: 51190,
      notCarried: [{ text: "documents or PDFs inside messages", count: 4 }], errors: [],
      updatedAt: "2026-11-19T10:09:00Z", finishedAt: "2026-11-19T10:09:00Z",
    }));

    const report = await openReport("claude_code");
    const text = report.textContent ?? "";
    expect(text).toContain("Import finished");
    expect(report.querySelector("[data-import-result='imported']")?.textContent).toBe("380");
    expect(report.querySelector("[data-import-result='skipped']")?.textContent).toBe("15");
    expect(text).toContain("Background runs left out");
    expect(text).toContain("51,190");
    expect(text).toContain("4 × documents or PDFs inside messages");
    expect(text).toContain("Could not be imported");
    expect(container.querySelector("[role='progressbar']")).toBeNull();
    expect(button(section("claude_code"), "Import again").disabled).toBe(false);
    expect(button(section("codex"), "Import").disabled).toBe(false);
  });

  it("opened in the middle of an import, shows that import instead of a fresh button", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ job: job({ total: 50, processed: 20, imported: 20, updatedAt: "2026-11-19T10:00:03Z" }) });
    await render();

    expect(container.textContent).toContain("20 of 50");
    expect(container.querySelector("button[aria-busy='true']")?.textContent).toBe("Import");
  });

  it("keeps the newest progress when an older status read arrives late", async () => {
    let resolveStatus: (value: { job?: ImportJob }) => void = () => undefined;
    vi.spyOn(bridgeApi, "importStatus").mockReturnValue(new Promise(resolve => { resolveStatus = resolve; }));
    await render();
    await send(job({ total: 50, processed: 40, updatedAt: "2026-11-19T10:00:09Z" }));

    await act(async () => { resolveStatus({ job: job({ total: 50, processed: 10, updatedAt: "2026-11-19T10:00:02Z" }) }); await flush(); });

    expect(container.textContent).toContain("40 of 50");
  });

  it("keeps a new job when a previous job arrives in the initial snapshot", async () => {
    let resolveStatus!: (value: { job: ImportJob }) => void;
    vi.spyOn(bridgeApi, "importStatus").mockReturnValue(new Promise(resolve => { resolveStatus = resolve; }));
    await render();
    await act(async () => { emit(job({ jobId: "new", total: 4, processed: 2 })); await flush(); });
    await act(async () => { resolveStatus({ job: job({ jobId: "old", status: "done" }) }); await flush(); });
    expect(container.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("50");
  });

  it("opens a failed import directly from the summary", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ job: job({ tool: "orca", status: "failed", errors: ["No database found"] }) });
    await render();
    expect(container.textContent).toContain("Import stopped");
    expect(container.querySelector("[data-transfer] [data-tool-mark=orca] img")).toBeTruthy();
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="View report for Orca"]')!.click(); await flush(); });
    expect(document.querySelector("[data-import-report=orca]")?.textContent).toContain("No database found");
  });

  it("shows one-time adoption warnings on a finished workspace import", async () => {
    vi.spyOn(bridgeApi, "importStatus").mockResolvedValue({ jobs: [
      job({
        jobId: "cond-1",
        tool: "conductor",
        status: "done",
        total: 1,
        processed: 1,
        imported: 1,
        warnings: ["Archiving a workspace in Conductor deletes the directory Bridge now uses. Archive it in Bridge instead to only forget it."],
        finishedAt: "2026-11-20T10:00:00Z",
      }),
    ] });
    await render();
    const warnings = section("conductor").querySelector("[data-import-warnings]");
    expect(warnings?.textContent).toContain("Archiving a workspace in Conductor deletes the directory Bridge now uses");
  });

  it("stops listening when the page closes", async () => {
    await render();
    await act(async () => root.unmount());
    expect(unlisten).toHaveBeenCalled();
    root = createRoot(container);
  });
});
