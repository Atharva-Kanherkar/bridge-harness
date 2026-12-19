// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { StoragePage } from "./StoragePage";
import { StorageCopilot, type StorageCopilotHost } from "./StorageCopilot";
import { Markdown } from "../Markdown";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

// The host app's half: the rail before a storage chat exists, sending through
// `brief` exactly as App does.
function copilotFor(ask: (prompt: string) => void): StorageCopilotHost {
  return { ask, render: (brief, selectedCount) => <StorageCopilot selectedCount={selectedCount} onAsk={question => ask(brief(question))} /> };
}

async function render(ask?: (prompt: string) => void) {
  await act(async () => { root.render(<StoragePage copilot={ask && copilotFor(ask)} />); });
  await act(async () => { await Promise.resolve(); });
}

// The confirmation is a modal, portalled out of the page.
const dialog = () => document.querySelector("[aria-label='Confirm deletion']");
const dialogButton = (label: string) => [...(dialog()?.querySelectorAll("button") ?? [])].find(node => node.textContent === label) as HTMLButtonElement | undefined;
const result = () => host.querySelector("[aria-label='Result']");
const settle = () => act(async () => { for (let tick = 0; tick < 5; tick++) await Promise.resolve(); });

const button = (label: string) =>
  [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
const row = (text: string) =>
  [...host.querySelectorAll("section[aria-label='Everything on this Mac'] li")].find(node => node.textContent?.includes(text));

const map = () => host.querySelector("[aria-label='Largest items by size']");
const tile = (label: string) => map()?.querySelector<HTMLButtonElement>(`button[aria-label^="${label} ·"]`);

it("separates volume usage from measured folders and opens the whole disk from the remainder", async () => {
  await render();
  const disk = host.querySelector("section[aria-label='Disk']")?.textContent ?? "";
  expect(disk).toContain("Available19.4 GB");
  expect(disk).toContain("of 494 GB");
  expect(disk).toContain("Nearly full");
  expect(disk).toContain("96%used");
  expect(disk).toContain("Home164 GB");
  expect(disk).toContain("Applications96.0 GB");
  expect(disk).toContain("Other used214 GB");
  expect(tile("Open Library")?.getAttribute("aria-label")).toContain("84.0 GB · 51%");
  expect(map()?.textContent).toContain("99% of measured space");
  await act(async () => { button("Explore whole disk · 214 GB")!.click(); });
  expect(button("Whole disk")?.getAttribute("aria-pressed")).toBe("true");
  expect(tile("Open Users")).toBeTruthy();
  expect(row("Unmapped space")?.textContent).toContain("51.6 GB");
  await act(async () => { tile("Open Applications")!.click(); });
  expect(button("Applications")?.getAttribute("aria-pressed")).toBe("true");
  expect(tile("Open Xcode.app")).toBeTruthy();
});

it("lists cleanup suggestions largest first with whether they rebuild themselves", async () => {
  await render();
  const suggestions = () => [...host.querySelectorAll("section[aria-label='Cleanup suggestions'] li")].map(node => node.textContent ?? "");
  expect(suggestions()[0]).toContain("Docker disk image");
  // The smallest wait behind "Show all".
  expect(suggestions().some(text => text.includes("npm cache"))).toBe(false);
  await act(async () => { button("Show all 7")!.click(); });
  expect(suggestions().find(text => text.includes("npm cache"))).toContain("Rebuilds itself");
});

it("drills into a folder and protects the standard ones", async () => {
  await render();
  expect(row("Documents")?.querySelector("[role=checkbox]")?.getAttribute("aria-disabled")).toBe("true");
  expect(row("Documents")?.textContent).toContain("Protected");
  await act(async () => { button("Downloads")!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(row("Xcode_16.4.xip")?.textContent).toContain("11.9 GB");
});

it("opens folders from the map and focuses files without selecting or deleting them", async () => {
  const remove = vi.spyOn(bridgeApi, "deletePaths");
  await render();
  await act(async () => { tile("Open Downloads")!.click(); });
  await act(async () => { tile("Locate Xcode_16.4.xip")!.click(); });
  expect(document.activeElement).toBe(row("Xcode_16.4.xip"));
  expect(host.querySelector("[aria-label='Selection']")).toBeNull();
  expect(remove).not.toHaveBeenCalled();
  await act(async () => { button("Home")!.click(); });
  expect(tile("Open Library")).toBeTruthy();
});

it("moves selected items to the Trash only after confirmation", async () => {
  const remove = vi.spyOn(bridgeApi, "deletePaths");
  await render();
  await act(async () => { button("Downloads")!.click(); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { (row("Xcode_16.4.xip")!.querySelector("[role=checkbox]") as HTMLButtonElement).click(); });
  await act(async () => { (row("Docker.dmg")!.querySelector("[role=checkbox]") as HTMLButtonElement).click(); });
  expect(host.querySelector("[aria-label='Selection']")?.textContent).toContain("2 selected · 14.0 GB");
  const bar = host.querySelector("[aria-label='Selection']")!;
  await act(async () => { [...bar.querySelectorAll("button")].find(node => node.textContent === "Move to Trash")!.click(); });
  expect(remove).not.toHaveBeenCalled();
  expect(dialog()?.textContent).toContain("Move 2 items to the Trash?");
  expect(dialog()?.textContent).toContain("Total14.0 GB");
  await act(async () => { dialogButton("Move to Trash")!.click(); });
  await settle();
  expect(remove).toHaveBeenCalledWith(["/Users/demo/Downloads/Xcode_16.4.xip", "/Users/demo/Downloads/Docker.dmg"], false);
  expect(result()?.textContent).toContain("Moved 2 items (14.0 GB) to the Trash");
  expect(dialog()).toBeNull();
  expect(row("Xcode_16.4.xip")).toBeUndefined();
});

it("sends the question as typed with what the page measured folded on as a snapshot", async () => {
  const ask = vi.fn();
  await render(ask);
  await act(async () => { button("What can I safely delete?")!.click(); });
  expect(ask).toHaveBeenCalledTimes(1);
  const prompt = ask.mock.calls[0][0] as string;
  expect(prompt.startsWith("What can I safely delete?")).toBe(true);
  expect(prompt).toContain("```storage-snapshot\n");
  expect(prompt).toContain("19.4 GB free of 494 GB");
  expect(prompt).toContain("Docker disk image: 31.0 GB");
  // The rules live in the agent's system prompt, never in the person's message.
  expect(prompt).not.toContain("wait for me to say yes");
});

it("re-sends the snapshot only when the page measured something new", async () => {
  const ask = vi.fn();
  await render(ask);
  await act(async () => { button("What can I safely delete?")!.click(); });
  await act(async () => { button("Why is System Data so large?")!.click(); });
  expect(ask.mock.calls[1][0]).not.toContain("storage-snapshot");
  await act(async () => { button("Downloads")!.click(); });
  await act(async () => { await Promise.resolve(); });
  // An earlier case trashed the installers from the shared mock disk.
  await act(async () => { (row("screen-recording.mov")!.querySelector("[role=checkbox]") as HTMLButtonElement).click(); });
  await act(async () => { button("Developer caches")!.click(); });
  const third = ask.mock.calls[2][0] as string;
  expect(third).toContain("Viewing ~/Downloads");
  expect(third).toContain("Selected on the page:\n- ~/Downloads/screen-recording.mov (1.6 GB)");
});

it("asks about one suggestion from its card", async () => {
  const ask = vi.fn();
  await render(ask);
  await act(async () => { button("Ask about Docker disk image")!.click(); });
  expect(ask.mock.calls[0][0]).toMatch(/^What is Docker disk image \(~\/Library\/Containers\/com\.docker\.docker\/Data\/vms, 31\.0 GB\)\?/);
});

it("lets an agent's plan card move ticked items to the Trash and tells the agent next time", async () => {
  const remove = vi.spyOn(bridgeApi, "deletePaths");
  const ask = vi.fn();
  const plan = JSON.stringify({ title: "Clear downloads", items: [
    { path: "~/Downloads/screen-recording.mov", sizeBytes: 1_600_000_000, why: "Old recording", safety: "safe" },
    { path: "~/Downloads/invoice.pdf", sizeBytes: 220_000, why: "A document you may want", safety: "review" },
  ] });
  await act(async () => {
    root.render(<StoragePage copilot={{ ask, render: brief => <div><Markdown text={"Here is a plan.\n\n```storage-plan\n" + plan + "\n```"} /><button type="button" onClick={() => ask(brief("thanks"))}>reply</button></div> }} />);
  });
  await act(async () => { await Promise.resolve(); });
  const card = host.querySelector("section[aria-label='Plan: Clear downloads']")!;
  expect(card.textContent).toContain("Rebuilds");
  expect(card.textContent).toContain("Review");
  // Only the safe item starts ticked.
  const go = [...card.querySelectorAll("button")].find(node => node.textContent?.startsWith("Move 1 to Trash"))!;
  expect(go.textContent).toContain("1.6 GB");
  await act(async () => { go.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(remove).toHaveBeenCalledWith(["/Users/demo/Downloads/screen-recording.mov"], false);
  expect(card.textContent).toContain("In Trash");
  expect(card.textContent).toContain("Moved 1 item");
  await act(async () => { button("reply")!.click(); });
  expect(ask.mock.calls.at(-1)![0]).toContain("Moved to the Trash from your plans (Trash not yet emptied):\n- ~/Downloads/screen-recording.mov");
});

it("approves a plan's command by replying to the agent", async () => {
  const ask = vi.fn();
  const plan = JSON.stringify({ title: "Tools", commands: [{ run: "brew cleanup --prune=all", why: "Old downloads", frees: 1_000_000_000 }] });
  await act(async () => {
    root.render(<StoragePage copilot={{ ask, render: () => <Markdown text={"```storage-plan\n" + plan + "\n```"} /> }} />);
  });
  await act(async () => { button("Run it")!.click(); });
  expect(ask.mock.calls[0][0]).toMatch(/^Approved: run `brew cleanup --prune=all`/);
  expect(host.textContent).toContain("Approved");
});

it("docks the storage chat in place of the intro once it exists", async () => {
  await act(async () => {
    root.render(<StoragePage copilot={{ ask: () => {}, render: () => <StorageCopilot selectedCount={0} onAsk={() => {}} chat={<section aria-label="Storage with Claude" />} /> }} />);
  });
  expect(host.querySelector("section[aria-label='Storage with Claude']")).not.toBeNull();
  expect(host.querySelector("aside[aria-label='Ask Bridge']")).toBeNull();
});

it("has no copilot when nothing can open a chat", async () => {
  await render();
  expect(host.querySelector("aside[aria-label='Ask Bridge']")).toBeNull();
});

it("tells the host the page opened, so the rail can start blank", async () => {
  const onVisit = vi.fn();
  await act(async () => { root.render(<StoragePage copilot={{ ask: () => {}, onVisit, render: () => null }} />); });
  expect(onVisit).toHaveBeenCalledTimes(1);
});

it("reopens an earlier storage chat from Recent", async () => {
  const open = vi.fn();
  await act(async () => {
    root.render(<StorageCopilot selectedCount={0} onAsk={() => {}} recent={[{ id: "s-1", title: "Docker cleanup", at: "" }]} onOpenRecent={open} />);
  });
  expect(host.querySelector("[aria-label='Recent storage chats']")?.textContent).toContain("Docker cleanup");
  await act(async () => { button("Docker cleanup")!.click(); });
  expect(open).toHaveBeenCalledWith("s-1");
});

it("maps small measured items while the rest of Home is still scanning", async () => {
  const real = bridgeApi.scanDirectory;
  vi.spyOn(bridgeApi, "scanDirectory").mockImplementation(async (path, refresh) => {
    const listing = await real(path, refresh);
    if (path !== null) return listing;
    return { ...listing, measuring: true, sizeBytes: 348_000, entries: [
      { ...listing.entries[0], name: "picture.png", path: `${listing.path}/picture.png`, kind: "file", sizeBytes: 348_000, measuring: false, protectedReason: null },
      { ...listing.entries[0], sizeBytes: null, measuring: true },
    ] };
  });
  await render();
  expect(host.textContent).toContain("Scanning · 348 KB measured");
  expect(host.textContent).toContain("Unclassified");
  expect(tile("Open Library")).toBeNull();
  expect(tile("Locate picture.png")).toBeTruthy();
});

it("updates the ring when Applications finishes without leaving Home", async () => {
  vi.useFakeTimers();
  try {
    const real = bridgeApi.scanDirectory;
    let pending = true;
    const scan = vi.spyOn(bridgeApi, "scanDirectory").mockImplementation(async (path, refresh) => {
      const listing = await real(path, refresh);
      if (path !== "/Applications" || !pending) return listing;
      return { ...listing, entries: [], sizeBytes: 0, measuring: true };
    });
    await render();
    expect(host.textContent).toContain("ApplicationsPending");
    pending = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(host.textContent).toContain("Applications96.0 GB");
    expect(tile("Open Library")).toBeTruthy();
    scan.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(scan).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps Home visible when the background Applications request fails", async () => {
  const real = bridgeApi.scanDirectory;
  vi.spyOn(bridgeApi, "scanDirectory").mockImplementation(async (path, refresh) => {
    if (path === "/Applications") throw new Error("Unavailable");
    return real(path, refresh);
  });
  await render();
  expect(host.textContent).toContain("ApplicationsUnavailable");
  expect(tile("Open Library")).toBeTruthy();
});

it("uses the volume reading when shared files would overfill the ring", async () => {
  const original = await bridgeApi.storageOverview();
  vi.spyOn(bridgeApi, "storageOverview").mockResolvedValue({ ...original,
    volume: { mountPoint: "/", totalBytes: 100_000_000_000, usedBytes: 60_000_000_000, freeBytes: 40_000_000_000 },
  });
  await render();
  const disk = host.querySelector("section[aria-label='Disk']")!;
  expect(disk.textContent).toContain("60%used");
  expect(disk.textContent).toContain("Shared or purgeable");
  expect(disk.querySelectorAll("circle[stroke-dasharray]")).toHaveLength(1);
  expect(disk.querySelector("circle[stroke-dasharray]")?.getAttribute("stroke-dasharray")).toBe("60 100");
});

it("preserves the unmapped tail in the denominator and lets people expand the list", async () => {
  const real = bridgeApi.scanDirectory;
  vi.spyOn(bridgeApi, "scanDirectory").mockImplementation(async (path, refresh) => {
    const listing = await real(path, refresh);
    if (path !== null) return listing;
    const entries = Array.from({ length: 10 }, (_, index) => ({
      ...listing.entries[0], name: `item-${index}`, path: `${listing.path}/item-${index}`, sizeBytes: 1000, partial: index === 0,
    }));
    return { ...listing, entries, sizeBytes: 12000, omittedCount: 4, omittedBytes: 2000 };
  });
  await render();
  expect(host.textContent).toContain("Partial scan");
  expect(map()?.textContent).toContain("50% of measured space");
  expect(tile("Open item-0")?.textContent).toContain("≥ 1.0 KB");
  expect(row("item-9")).toBeUndefined();
  await act(async () => { button("Show 2 more items")!.click(); });
  expect(row("item-9")).toBeTruthy();
  expect(row("4 smaller items")?.textContent).toContain("2.0 KB");
});

const divider = () => host.querySelector("[role=separator][aria-label='Resize storage assistant']") as HTMLElement | null;
const railVar = () => (host.querySelector("[data-settings-column] > div") as HTMLElement | null)?.style.getPropertyValue("--storage-rail");
const pointer = (target: EventTarget, type: string, clientX: number) =>
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX }));
const key = (target: HTMLElement, name: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: name }));

it("lets the assistant rail be dragged wider and remembers the width", async () => {
  localStorage.removeItem("bridge.storage.railWidth");
  await render(() => {});
  const handle = divider()!;
  expect(handle.getAttribute("aria-valuenow")).toBe("384");
  expect(railVar()).toBe("384px");

  await act(async () => {
    pointer(handle, "pointerdown", 600);
    pointer(window, "pointermove", 500);
    pointer(window, "pointerup", 500);
  });
  expect(handle.getAttribute("aria-valuenow")).toBe("484");
  expect(railVar()).toBe("484px");
  expect(localStorage.getItem("bridge.storage.railWidth")).toBe("484");

  // Released: further moves do nothing.
  await act(async () => { pointer(window, "pointermove", 100); });
  expect(handle.getAttribute("aria-valuenow")).toBe("484");

  act(() => root.unmount());
  root = createRoot(host);
  await render(() => {});
  expect(divider()!.getAttribute("aria-valuenow")).toBe("484");
});

it("resizes the rail from the keyboard, clamps it, and resets on double-click", async () => {
  localStorage.removeItem("bridge.storage.railWidth");
  await render(() => {});
  const handle = divider()!;
  await act(async () => { key(handle, "ArrowLeft"); });
  expect(handle.getAttribute("aria-valuenow")).toBe("400");
  await act(async () => { key(handle, "ArrowRight"); key(handle, "ArrowRight"); });
  expect(handle.getAttribute("aria-valuenow")).toBe("368");
  await act(async () => { key(handle, "End"); });
  expect(handle.getAttribute("aria-valuenow")).toBe("720");
  await act(async () => { key(handle, "Home"); });
  expect(handle.getAttribute("aria-valuenow")).toBe("320");
  await act(async () => {
    pointer(handle, "pointerdown", 600);
    pointer(window, "pointermove", 2000);
    pointer(window, "pointerup", 2000);
  });
  expect(handle.getAttribute("aria-valuenow")).toBe("320");
  await act(async () => { handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(handle.getAttribute("aria-valuenow")).toBe("384");
});

it("ignores a stored rail width it cannot use", async () => {
  localStorage.setItem("bridge.storage.railWidth", "9000");
  await render(() => {});
  expect(divider()!.getAttribute("aria-valuenow")).toBe("720");
  act(() => root.unmount());
  root = createRoot(host);
  localStorage.setItem("bridge.storage.railWidth", "wide");
  await render(() => {});
  expect(divider()!.getAttribute("aria-valuenow")).toBe("384");
});

it("has no resize handle without a copilot", async () => {
  await render();
  expect(divider()).toBeNull();
});

it("keeps the confirmation open and working until the delete answers", async () => {
  let answer!: (value: Awaited<ReturnType<typeof bridgeApi.deletePaths>>) => void;
  vi.spyOn(bridgeApi, "deletePaths").mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await render();
  await act(async () => { button("Show all 7")!.click(); });
  await act(async () => { button("Move npm cache to the Trash")!.click(); });
  expect(dialog()?.textContent).toContain("Move npm cache to the Trash?");
  await act(async () => { dialogButton("Move to Trash")!.click(); });
  expect(dialogButton("Move to Trash")?.disabled).toBe(true);
  expect(dialogButton("Move to Trash")?.getAttribute("aria-busy")).toBe("true");
  expect(dialogButton("Cancel")?.disabled).toBe(true);
  await act(async () => { answer({ deleted: ["/Users/demo/.npm"], failed: [], bytesFreed: 3_300_000_000, trashed: true }); });
  await settle();
  expect(dialog()).toBeNull();
  expect(result()?.getAttribute("role")).toBe("status");
  expect(result()?.textContent).toContain("Moved 1 item (3.3 GB) to the Trash. The space comes back when you empty it.");
});

it("lists each refusal with its reason where the person can see it", async () => {
  vi.spyOn(bridgeApi, "deletePaths").mockResolvedValueOnce({
    deleted: [],
    failed: [{ path: "/Users/demo/Library/Containers/com.docker.docker/Data/vms", reason: "macOS protects it (privacy protection or a locked item). Finder could not move it either: It was cancelled." }],
    bytesFreed: 0,
    trashed: true,
  });
  await render();
  await act(async () => { button("Move Docker disk image to the Trash")!.click(); });
  await act(async () => { dialogButton("Move to Trash")!.click(); });
  await settle();
  const toast = result()!;
  expect(toast.getAttribute("role")).toBe("alert");
  expect(toast.textContent).toContain("Nothing was moved.");
  expect(toast.textContent).toMatch(/Docker disk image [mM]acOS protects it/);
  // Nothing went to the Trash, so there is nothing to empty.
  expect([...toast.querySelectorAll("button")].some(node => node.textContent === "Empty Trash")).toBe(false);
  await act(async () => { (toast.querySelector("[aria-label='Dismiss']") as HTMLButtonElement).click(); });
  expect(result()).toBeNull();
});

it("deletes permanently only after a second, explicit step", async () => {
  const remove = vi.spyOn(bridgeApi, "deletePaths").mockResolvedValueOnce({ deleted: ["/Users/demo/.cache"], failed: [], bytesFreed: 9_200_000_000, trashed: false });
  await render();
  await act(async () => { button("Move Tool caches to the Trash")!.click(); });
  await act(async () => { dialogButton("Delete permanently…")!.click(); });
  expect(dialog()?.textContent).toContain("Delete Tool caches permanently?");
  expect(dialog()?.textContent).toContain("This cannot be undone.");
  await act(async () => { dialogButton("Back")!.click(); });
  expect(dialog()?.textContent).toContain("Move Tool caches to the Trash?");
  await act(async () => { dialogButton("Delete permanently…")!.click(); });
  await act(async () => { dialogButton("Delete permanently")!.click(); });
  await settle();
  expect(remove).toHaveBeenCalledWith(["/Users/demo/.cache"], true);
  expect(result()?.textContent).toContain("Deleted 1 item (9.2 GB).");
});

it("offers to empty the Trash right after moving something there", async () => {
  vi.spyOn(bridgeApi, "deletePaths").mockResolvedValueOnce({ deleted: ["/Users/demo/.cache"], failed: [], bytesFreed: 9_200_000_000, trashed: true });
  const empty = vi.spyOn(bridgeApi, "emptyTrash").mockResolvedValueOnce({ emptied: true, detail: null });
  await render();
  await act(async () => { button("Move Tool caches to the Trash")!.click(); });
  await act(async () => { dialogButton("Move to Trash")!.click(); });
  await settle();
  await act(async () => { [...result()!.querySelectorAll("button")].find(node => node.textContent === "Empty Trash")!.click(); });
  expect(dialog()?.textContent).toContain("Empty the Trash?");
  await act(async () => { dialogButton("Empty Trash")!.click(); });
  await settle();
  expect(empty).toHaveBeenCalledTimes(1);
  expect(result()?.textContent).toContain("The Trash is empty.");
});

it("opens a folder Bridge empties one item at a time instead of trashing it whole", async () => {
  await render();
  expect(button("Move Downloads to the Trash")).toBeUndefined();
  await act(async () => { button("Choose what to remove from Downloads")!.click(); });
  await settle();
  expect(host.querySelector("nav[aria-label='Folder']")?.textContent).toBe("HomeDownloads");
});

it("measures again when the storage agent finishes a turn", async () => {
  const scan = vi.spyOn(bridgeApi, "scanDirectory");
  const host = (working: boolean) => ({ ask: () => {}, working, render: () => null });
  await act(async () => { root.render(<StoragePage copilot={host(true)} />); });
  await settle();
  scan.mockClear();
  await act(async () => { root.render(<StoragePage copilot={host(false)} />); });
  await settle();
  expect(scan).toHaveBeenCalledWith(null, true);
});
