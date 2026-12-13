// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { mockShareArtifact, resetArtifactsMock } from "../../artifactsMock";
import { mockCreatePage, mockEditPage, mockReadPage, resetMockNotes } from "../../notesMock";
import { PublishPanel, publishedLabel } from "./PublishPanel";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetMockNotes();
  resetArtifactsMock();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const button = (label: string) => [...document.body.querySelectorAll("button")].reverse().find(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
const click = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`no button ${label}: ${document.body.textContent}`);
  await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
};
const type = async (label: string, value: string) => {
  const input = document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const versionLabels = () => [...document.body.querySelectorAll('section[aria-label="Versions"] li')].map(item => item.textContent ?? "");

async function mount(flush = vi.fn(async () => true), onChanged = vi.fn()) {
  const page = mockCreatePage({ title: "Launch plan", content: "Ship it." });
  act(() => root.render(<PublishPanel pageId={page.id} flush={flush} onChanged={onChanged} />));
  await settle();
  return { id: page.id, flush, onChanged };
}

it("publishes a page once, names a version, and says when nothing changed", async () => {
  const { id, flush } = await mount();
  expect(button("Publish")).toBeTruthy();
  await click("Publish");
  expect(document.body.textContent).toContain("A frozen copy goes to Bridge Cloud");
  await type("Version name", "First cut");
  await click("Publish");
  expect(flush).toHaveBeenCalled();
  expect(document.body.textContent).toContain("Published just now");
  expect(document.body.textContent).toContain("https://pages.bridge.test/a/art_mock");
  expect(versionLabels()).toEqual([expect.stringContaining("First cut")]);
  expect(versionLabels()[0]).toContain("Current");
  await click("Publish changes");
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe("Nothing changed since the last version.");
  expect(versionLabels()).toHaveLength(1);
  // The header pill shows the page is live.
  expect(document.body.querySelector('button[aria-haspopup="dialog"]')?.textContent).toBe("Published");
  expect(mockReadPage(id).markdown).toBe("Ship it.");
});

it("offers one link: the public one while it is on, the signed-in one otherwise", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const { id } = await mount();
  await click("Publish");
  await click("Publish");
  const artifact = (await bridgeApi.pageArtifact(id))!;
  await click("Copy link");
  expect(writeText).toHaveBeenLastCalledWith(artifact.links.webUrl);
  // The owner turns the public link on in Share; reopening shows only that link.
  const shared = mockShareArtifact({ artifactId: artifact.id, publicLink: "viewer" });
  await click("Published");
  await click("Published");
  expect(document.body.textContent).toContain(shared.links.publicUrl!);
  expect(document.body.textContent).not.toContain(artifact.links.webUrl);
  await click("Copy link");
  expect(writeText).toHaveBeenLastCalledWith(shared.links.publicUrl);
});

it("restores an older version into the page and the link, and deletes one only after asking", async () => {
  const { id, onChanged } = await mount();
  await click("Publish");
  await click("Publish");
  mockEditPage({ id, text: "Ship it on Friday." });
  await type("Version name", "Friday");
  await click("Publish changes");
  expect(versionLabels()).toHaveLength(2);
  const olderRow = [...document.body.querySelectorAll('section[aria-label="Versions"] li')].find(item => !item.textContent?.includes("Current"))!;
  const olderLabel = olderRow.querySelector("span")?.textContent ?? "";
  await click(`Restore ${olderLabel}`);
  expect(mockReadPage(id).markdown).toBe("Ship it.");
  expect(onChanged).toHaveBeenCalled();
  expect(document.body.textContent).toContain("Restored.");
  // Friday is no longer current, so it can go, after a confirmation.
  await click("Delete Friday");
  expect(document.body.querySelector('[role="alertdialog"]')?.textContent).toContain("Delete this version for good?");
  await click("Delete");
  expect(versionLabels()).toHaveLength(1);
  expect(versionLabels()[0]).toContain("Current");
  expect(button(`Delete ${olderLabel}`)).toBeUndefined();
});

it("renames a version and unpublishes, keeping the versions", async () => {
  await mount();
  await click("Publish");
  await click("Publish");
  const label = document.body.querySelector('section[aria-label="Versions"] li span')?.textContent ?? "";
  await click(`Name ${label}`);
  await type("Name", "Launch day");
  await act(async () => { document.body.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
  expect(versionLabels()[0]).toContain("Launch day");
  await click("Unpublish");
  expect(document.body.textContent).toContain("The link no longer shows this page.");
  expect(document.body.querySelector('button[aria-haspopup="dialog"]')?.textContent).toBe("Publish");
  expect(versionLabels()[0]).not.toContain("Current");
  expect(button("Delete Launch day")).toBeTruthy();
});

it("resets stale artifact state when switching to an unpublished page", async () => {
  const { flush, onChanged } = await mount();
  await click("Publish");
  await click("Publish");
  expect(document.body.querySelector('button[aria-haspopup="dialog"]')?.textContent).toBe("Published");
  const second = mockCreatePage({ title: "Draft", content: "Not live." });
  act(() => root.render(<PublishPanel pageId={second.id} flush={flush} onChanged={onChanged} />));
  await settle();
  expect(document.body.querySelector('button[aria-haspopup="dialog"]')?.textContent).toBe("Publish");
  expect(document.body.textContent).not.toContain("https://pages.bridge.test/a/art_mock");
});

it("shows a refused publish in plain words and keeps the page as it was", async () => {
  vi.spyOn(bridgeApi, "publishArtifact").mockRejectedValue(new Error("Sign in to Bridge to publish and share pages."));
  await mount();
  await click("Publish");
  await click("Publish");
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Sign in to Bridge to publish and share pages.");
});

it("does not publish when what was typed could not be stored", async () => {
  const publish = vi.spyOn(bridgeApi, "publishArtifact");
  await mount(vi.fn(async () => false));
  await click("Publish");
  await click("Publish");
  expect(publish).not.toHaveBeenCalled();
});

it("words the time since publishing", () => {
  const now = new Date("2026-12-11T10:00:00Z");
  expect(publishedLabel(null, now)).toBe("Not published");
  expect(publishedLabel("2026-12-11T09:59:40Z", now)).toBe("Published just now");
  expect(publishedLabel("2026-12-11T09:58:00Z", now)).toBe("Published 2m ago");
  expect(publishedLabel("2026-12-11T07:00:00Z", now)).toBe("Published 3h ago");
});
