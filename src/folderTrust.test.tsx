// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { FolderTrustToast, listFiles } from "./components/FolderTrustToast";
import { FolderTrustSetting } from "./components/settings/FolderTrustSetting";
import { useFolderTrust } from "./folderTrust";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement, root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const button = (text: string) => [...container.querySelectorAll("button")].find(node => node.textContent === text || node.getAttribute("aria-label") === text)!;
const prefs = (folderTrust?: Record<string, boolean>) => ({ revision: 1, values: folderTrust ? { folderTrust } : {} });

function Draft({ workspaceId, account }: { workspaceId: string | null; account?: string }) {
  const trust = useFolderTrust(workspaceId, account);
  return trust.question ? <FolderTrustToast question={trust.question} onAnswer={trust.answer} onDismiss={trust.dismiss} /> : null;
}
const draft = async (workspaceId: string | null, account?: string) => {
  act(() => root.render(<Draft workspaceId={workspaceId} account={account} />));
  await settle();
};

it("names what is skipped, and saves the folder's answer", async () => {
  const ask = vi.spyOn(bridgeApi, "getFolderTrust").mockResolvedValue({ folder: "/work/shop", files: ["CLAUDE.md", ".claude/settings.json"] });
  const save = vi.spyOn(bridgeApi, "saveAppPreferences").mockResolvedValue(prefs({ "/work/shop": true }));
  await draft("w1", "team");
  expect(ask).toHaveBeenCalledWith("w1", "team");
  expect(container.textContent).toContain("Do you trust shop?");
  expect(container.textContent).toContain("Claude skips its CLAUDE.md and .claude/settings.json.");
  act(() => button("Trust folder").click());
  await settle();
  expect(save).toHaveBeenCalledWith({ folderTrust: { "/work/shop": true } });
  expect(container.textContent).toBe("");
});

it("says nothing with no project open, nothing to ask, or a failed check", async () => {
  const ask = vi.spyOn(bridgeApi, "getFolderTrust").mockResolvedValue({ files: [] });
  await draft(null);
  expect(ask).not.toHaveBeenCalled();
  await draft("w1");
  expect(container.textContent).toBe("");
  ask.mockRejectedValue(new Error("offline"));
  await draft("w2");
  expect(container.textContent).toBe("");
});

it("closing it saves nothing and keeps it closed; a failed save keeps it open", async () => {
  vi.spyOn(bridgeApi, "getFolderTrust").mockResolvedValue({ folder: "/work/shop", files: ["CLAUDE.md"] });
  const save = vi.spyOn(bridgeApi, "saveAppPreferences").mockRejectedValue(new Error("disk full"));
  await draft("w1");
  act(() => button("Keep skipping").click());
  await settle();
  expect(save).toHaveBeenCalledWith({ folderTrust: { "/work/shop": false } });
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  save.mockClear();
  act(() => button("Dismiss notification").click());
  await draft(null);
  await draft("w1");
  expect(container.textContent).toBe("");
  expect(save).not.toHaveBeenCalled();
});

it("Settings lists the answers and changes one", async () => {
  vi.spyOn(bridgeApi, "getAppPreferences").mockResolvedValue(prefs({ "/work/shop": true }));
  const save = vi.spyOn(bridgeApi, "saveAppPreferences").mockResolvedValue(prefs({ "/work/shop": false }));
  act(() => root.render(<FolderTrustSetting />));
  await settle();
  act(() => button("Trust /work/shop").click());
  await settle();
  expect(save).toHaveBeenCalledWith({ folderTrust: { "/work/shop": false } });
  expect(container.textContent).toContain("Claude skips this folder's CLAUDE.md, settings and hooks.");
});

it("shortens a long list of files", () => {
  expect(listFiles(["CLAUDE.md"])).toBe("CLAUDE.md");
  expect(listFiles(["CLAUDE.md", ".mcp.json", ".claude/rules"])).toBe("CLAUDE.md, .mcp.json and .claude/rules");
  expect(listFiles(["a", "b", "c", "d", "e"])).toBe("a, b and 3 more");
});
