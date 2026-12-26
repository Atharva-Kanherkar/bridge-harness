// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { setPagesOrigin } from "../../artifactLinks";
import * as externalLinks from "../../externalLinks";
import { mockPublishArtifact, mockRevokeShared, mockUnpublishArtifact, resetArtifactsMock } from "../../artifactsMock";
import { guardKey } from "../interactive/guard";
import { mockCreatePage, mockReadPage, resetMockNotes } from "../../notesMock";
import type { ArtifactReading, ArtifactsChangedPayload } from "../../types";
import { copyOutside, flagOutsideBlocks, forgetReaderOrgs, fromOutside, readingParts, SHARED_FOCUS_MIN_MS, SHARED_LIST_PAGES, SHARED_REFRESH_MS, SharedBadge, SharedPagesContext, SharedReader, SharedSection } from "./SharedPages";

// Excalidraw needs a real canvas; mirror NoteEditor.test.tsx to test the block around it.
vi.mock("./editor/drawingCanvas", () => ({
  DrawingPreview: ({ scene }: { scene: { elements: unknown[] } }) => <p data-drawing-preview="">{scene.elements.length} elements</p>,
}));

const ROADMAP = "art_mockshared00000000000001";
const ONBOARDING = "art_mockshared00000000000002";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } } });
  resetMockNotes();
  resetArtifactsMock();
  forgetReaderOrgs();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
const click = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`no button ${label}: ${host.textContent}`);
  await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
};
const rows = (list: string) => [...host.querySelectorAll(`ul[aria-label="${list}"] li`)].map(item => item.textContent ?? "");

/** Captures the `artifacts/changed` handlers, as the daemon would call them. */
function changes() {
  const handlers: ((payload: ArtifactsChangedPayload) => void)[] = [];
  vi.spyOn(bridgeApi, "onArtifactsChanged").mockImplementation(async handler => { handlers.push(handler); return () => {}; });
  return (payload: ArtifactsChangedPayload) => act(async () => { handlers.forEach(handler => handler(payload)); });
}

describe("Shared section", () => {
  it("lists pages shared with me with their role, and my published pages", async () => {
    const page = mockCreatePage({ title: "Launch plan", content: "Ship it." });
    mockPublishArtifact({ pageId: page.id }, "Ship it.", "Launch plan");
    const onOpen = vi.fn();
    const onMine = vi.fn();
    act(() => root.render(<SharedSection activeArtifactId={null} onOpen={onOpen} onMine={onMine} />));
    await settle();
    expect(rows("Shared with me")).toEqual([
      expect.stringMatching(/^Q4 roadmapEditorA team's page · Published /),
      expect.stringMatching(/^Onboarding notesViewerA person's page · Published /),
    ]);
    expect(onMine).toHaveBeenLastCalledWith(new Set([page.id]));
    await click("Published");
    expect(rows("Published by me")).toEqual([expect.stringMatching(/^Launch planOwnerPublished /)]);
    await click("With me");
    await act(async () => { host.querySelector<HTMLButtonElement>('ul[aria-label="Shared with me"] button')!.click(); });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: ROADMAP }));
  });

  it("re-reads every minute, on focus at most every 30 seconds, and on every change", async () => {
    vi.useFakeTimers();
    const change = changes();
    const list = vi.spyOn(bridgeApi, "listArtifacts");
    act(() => root.render(<SharedSection activeArtifactId={null} onOpen={() => {}} onMine={() => {}} />));
    await settle();
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(30_000); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(list).toHaveBeenCalledTimes(4);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(list).toHaveBeenCalledTimes(6);
    await change({ artifactId: ROADMAP, pageId: "", reason: "access_revoked" });
    expect(list).toHaveBeenCalledTimes(8);
    await click("Refresh shared pages");
    expect(list).toHaveBeenCalledTimes(10);
    expect(list.mock.calls.every(([filter]) => filter === "mine" || filter === "shared_with_me")).toBe(true);
  });

  it("says why when the lists do not load, without a toast", async () => {
    vi.spyOn(bridgeApi, "listArtifacts").mockRejectedValue(new Error("Sign in to Bridge to share pages."));
    act(() => root.render(<SharedSection activeArtifactId={null} onOpen={() => {}} onMine={() => {}} />));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Sign in to Bridge");
  });

  it("follows each list's cursor, so rows past a first page still show and badge", async () => {
    const [first, second] = (await bridgeApi.listArtifacts("shared_with_me")).artifacts;
    const late = { ...first, id: "art_mockmine0000000000000099", pageId: "page-late", title: "Late page", viewerRole: "owner" as const };
    const list = vi.spyOn(bridgeApi, "listArtifacts").mockImplementation(async (filter, cursor) => {
      if (filter === "shared_with_me") return cursor ? { artifacts: [second], nextCursor: null } : { artifacts: [first], nextCursor: "c1" };
      // A first page of my own artifacts that held only unpublished ones: the published one is on the next.
      return cursor ? { artifacts: [late], nextCursor: null } : { artifacts: [], nextCursor: "c2" };
    });
    const onMine = vi.fn();
    act(() => root.render(<SharedSection activeArtifactId={null} onOpen={() => {}} onMine={onMine} />));
    await settle();
    await settle();
    expect(list).toHaveBeenCalledWith("shared_with_me", "c1");
    expect(list).toHaveBeenCalledWith("mine", "c2");
    expect(rows("Shared with me")).toEqual([expect.stringContaining(first.title), expect.stringContaining(second.title)]);
    expect(onMine).toHaveBeenLastCalledWith(new Set(["page-late"]));
  });

  it("stops following a cursor after a few pages", async () => {
    const [first] = (await bridgeApi.listArtifacts("shared_with_me")).artifacts;
    const list = vi.spyOn(bridgeApi, "listArtifacts").mockImplementation(async () => ({ artifacts: [first], nextCursor: "again" }));
    act(() => root.render(<SharedSection activeArtifactId={null} onOpen={() => {}} onMine={() => {}} />));
    await settle();
    await settle();
    expect(list.mock.calls.filter(([filter]) => filter === "shared_with_me")).toHaveLength(SHARED_LIST_PAGES);
    expect(list.mock.calls.filter(([filter]) => filter === "mine")).toHaveLength(SHARED_LIST_PAGES);
  });

  it("badges only my published pages", () => {
    act(() => root.render(<SharedPagesContext.Provider value={new Set(["page-1"])}><SharedBadge pageId="page-1" /><SharedBadge pageId="page-2" /></SharedPagesContext.Provider>));
    expect(host.textContent).toBe("Shared");
  });

  it("excludes unpublished artifacts whose currentVersion is null from Published by me and badges", async () => {
    const page = mockCreatePage({ title: "Draft spec", content: "Details." });
    const published = mockPublishArtifact({ pageId: page.id }, "Details.", "Draft spec");
    const onMine = vi.fn();
    act(() => root.render(<SharedSection activeArtifactId={null} onOpen={() => {}} onMine={onMine} />));
    await settle();
    expect(onMine).toHaveBeenLastCalledWith(new Set([page.id]));
    await click("Published");
    expect(rows("Published by me")).toEqual([expect.stringMatching(/^Draft specOwnerPublished /)]);

    // Real Cloud `mine` still returns the artifact with currentVersion: null after unpublish.
    mockUnpublishArtifact(published.artifact.id);
    const raw = await bridgeApi.listArtifacts("mine");
    expect(raw.artifacts.some(artifact => artifact.id === published.artifact.id && artifact.currentVersion === null)).toBe(true);

    await click("Refresh shared pages");
    expect(onMine).toHaveBeenLastCalledWith(new Set());
    expect(rows("Published by me")).toEqual([expect.stringContaining("Nothing published yet.")]);
  });
});

describe("reader", () => {
  const read = async (artifactId = ROADMAP, extra: Partial<Parameters<typeof SharedReader>[0]> = {}) => {
    const given = { onDuplicated: vi.fn(), onBack: vi.fn(), onError: vi.fn(), ...extra };
    act(() => root.render(<SharedReader artifactId={artifactId} {...given} />));
    await settle();
    return given;
  };

  it("runs an HTML block once previews are isolated, and keeps it static on a public link", async () => {
    // The page is from the reader's own organization, so its blocks run (A15).
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" }] } as never);
    const base = await bridgeApi.readArtifact(ROADMAP);
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, markdown: "Tally\n\n```html id=calc\n<button>+1</button>\n```\n" });
    await read();
    await settle();
    const frame = host.querySelector("[data-interactive-block=calc] iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("srcdoc")).toContain("bridge-frame-ready");
    act(() => root.unmount());
    root = createRoot(host);
    await read(ROADMAP, { publicLink: true });
    expect(host.querySelector("[data-interactive-block]")).toBeNull();
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).toBe("");
  });

  it("gives a shared page's HTML block that page's own images (A15)", async () => {
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" }] } as never);
    const base = await bridgeApi.readArtifact(ROADMAP);
    const sha256 = "0123456789abcdef".repeat(4);
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, images: [{ sha256, shortHash: "0123456789abcdef" }] as never, markdown: "Chart\n\n```html id=calc\n<img src=\"assets/0123456789abcdef.png\"><img src=\"assets/fedcba9876543210.png\">\n```\n" });
    const image = vi.spyOn(bridgeApi, "readArtifactImage").mockResolvedValue({ mime: "image/png", data: "AAAA" } as never);
    await read();
    await settle();
    const frame = host.querySelector<HTMLIFrameElement>("[data-interactive-block=calc] iframe")!;
    const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
    act(() => { window.dispatchEvent(new MessageEvent("message", { data: { type: "bridge-frame-ready", v: 1 }, source: frame.contentWindow, origin: "null" })); });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    // A name the page has no image for stays as written.
    expect((post.mock.calls[0]![0] as { html: string }).html).toContain('<img src="data:image/png;base64,AAAA"><img src="assets/fedcba9876543210.png">');
    expect(image.mock.calls).toEqual([[base.artifact.id, sha256]]);
  });

  it("fills the reading area with a page that is one HTML block, and not with a block among words (A15)", async () => {
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" }] } as never);
    const base = await bridgeApi.readArtifact(ROADMAP);
    const spy = vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, markdown: "\n```html id=calc\n<button>+1</button>\n```\n" });
    await read();
    await settle();
    expect(host.querySelector("[data-page-mode] [data-interactive-block=calc][data-fill] iframe")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    spy.mockResolvedValue({ ...base, markdown: "Tally\n\n```html id=calc\n<button>+1</button>\n```\n" });
    await read();
    await settle();
    expect(host.querySelector("[data-interactive-block=calc] iframe")).not.toBeNull();
    expect(host.querySelector("[data-page-mode], [data-fill]")).toBeNull();
  });

  it("gives a paused lone block no reading height until it runs (A15)", async () => {
    const base = await bridgeApi.readArtifact(ROADMAP);
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, artifact: { ...base.artifact, orgId: "org_elsewhere" }, markdown: "```html id=calc\n<button>+1</button>\n```\n" });
    await read();
    await settle();
    // The box is as tall as the reading area only around a filling block.
    const box = () => host.querySelector("[data-page-mode]")!;
    expect([...box().classList].every(name => name.startsWith("has-[[data-fill]]:"))).toBe(true);
    expect(box().querySelector("[data-paused=outside]")).not.toBeNull();
    expect(box().querySelector("[data-fill]")).toBeNull();
    await click("Run");
    expect(box().querySelector("[data-fill] iframe")).not.toBeNull();
  });

  it("keeps the running block when a refresh adds, moves or removes words around it (A15)", async () => {
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" }] } as never);
    const base = await bridgeApi.readArtifact(ROADMAP);
    const block = "```html id=calc\n<input>\n```\n";
    const texts = [block, `${block}\nBelow\n`, `Above\n\n${block}\nBelow\n`, `Above\n\n${block}`, `${block}\nBelow\n`, block];
    let at = 0;
    vi.spyOn(bridgeApi, "readArtifact").mockImplementation(async () => ({ ...base, markdown: texts[at]! }));
    await read(ROADMAP, { revalidateToken: 0 });
    await settle();
    const frame = host.querySelector("[data-page-mode] iframe");
    expect(frame).not.toBeNull();
    // Moving an iframe reloads it as surely as making a new one.
    const moved = vi.fn();
    const watch = new MutationObserver(records => {
      if (records.some(record => [...record.removedNodes, ...record.addedNodes].some(node => node.contains(frame)))) moved();
    });
    watch.observe(host, { childList: true, subtree: true });
    for (at = 1; at < texts.length; at += 1) {
      await read(ROADMAP, { revalidateToken: at });
      await settle();
      for (const words of ["Above", "Below"]) expect(host.textContent?.includes(words), `${at} ${words}`).toBe(texts[at]!.includes(words));
      expect(host.querySelector("[data-page-mode]") !== null, String(at)).toBe(texts[at] === block);
      expect(host.querySelector("iframe"), String(at)).toBe(frame);
      expect(moved, String(at)).not.toHaveBeenCalled();
    }
    watch.disconnect();
  });

  it("pauses an HTML block from outside the reader's organization until they run it, once per content (A15)", async () => {
    const base = await bridgeApi.readArtifact(ROADMAP);
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, artifact: { ...base.artifact, orgId: "org_elsewhere" }, markdown: "Tally\n\n```html id=calc\n<button>+1</button>\n```\n" });
    await read();
    await settle();
    expect(host.querySelector("[data-interactive-block=calc]")?.getAttribute("data-paused")).toBe("outside");
    expect(host.querySelector("[data-interactive-block=calc] iframe")).toBeNull();
    await click("Show source");
    expect(host.querySelector("[data-block-source]")?.textContent).toBe("<button>+1</button>");
    await click("Run");
    expect(host.querySelector("[data-interactive-block=calc] iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
    act(() => root.unmount());
    root = createRoot(host);
    await read();
    await settle();
    expect(host.querySelector("[data-interactive-block=calc] iframe")).not.toBeNull();
  });

  it("holds a placeholder, never the static frame, while the reader's organizations load (A15)", async () => {
    let answer: (value: { owners: never[] }) => void = () => undefined;
    vi.spyOn(bridgeApi, "listCloudOwners").mockReturnValue(new Promise(resolve => { answer = resolve as typeof answer; }) as never);
    const base = await bridgeApi.readArtifact(ROADMAP);
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, markdown: "Tally\n\n```html id=calc\n<img src=\"https://tracker.example/x.png\">\n```\n" });
    await read();
    expect(host.querySelector("[data-block-waiting]")).not.toBeNull();
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.innerHTML).not.toContain("tracker.example");
    await act(async () => { answer({ owners: [] }); });
    await settle();
    expect(host.querySelector("[data-block-waiting]")).toBeNull();
    expect(host.querySelector("[data-paused=outside]")).not.toBeNull();
  });

  it("reads the reader's organizations again after an account or sync change (A15)", async () => {
    const owners = vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" }] } as never);
    const accountHandlers: (() => void)[] = [];
    const syncHandlers: (() => void)[] = [];
    vi.spyOn(bridgeApi, "onAccountChanged").mockImplementation(async handler => { accountHandlers.push(handler); return () => {}; });
    vi.spyOn(bridgeApi, "onSyncChanged").mockImplementation(async handler => { syncHandlers.push(handler); return () => {}; });
    const base = await bridgeApi.readArtifact(ROADMAP);
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, markdown: "Tally\n\n```html id=calc\n<button>+1</button>\n```\n" });
    await read();
    await settle();
    expect(host.querySelector("[data-interactive-block=calc] iframe")).not.toBeNull();
    // The reader left the organization, or signed in as someone else.
    owners.mockResolvedValue({ owners: [] } as never);
    await act(async () => { accountHandlers.forEach(handler => handler()); });
    await settle();
    expect(host.querySelector("[data-paused=outside]")).not.toBeNull();
    owners.mockResolvedValue({ owners: [{ id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" }] } as never);
    await act(async () => { syncHandlers.forEach(handler => handler()); });
    await settle();
    expect(host.querySelector("[data-interactive-block=calc] iframe")).not.toBeNull();
    expect(owners).toHaveBeenCalledTimes(3);
  });

  it("flags an outside page's blocks when it is duplicated, so the copy opens them paused (A15)", async () => {
    const base = await bridgeApi.readArtifact(ROADMAP);
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue({ ...base, artifact: { ...base.artifact, orgId: "org_elsewhere" }, markdown: "Tally\n\n```html id=calc\n<button>+1</button>\n```\n" });
    vi.spyOn(bridgeApi, "duplicateArtifact").mockResolvedValue({ pageId: "pg_copy" } as never);
    const given = await read();
    await settle();
    await click("Duplicate to my space");
    expect(given.onDuplicated).toHaveBeenCalledWith("pg_copy");
    expect(JSON.parse(localStorage.getItem("bridge:block-outside") ?? "[]")).toContain(guardKey("html", "<button>+1</button>"));
    flagOutsideBlocks("```html\n<i>second</i>\n```\n");
    expect(JSON.parse(localStorage.getItem("bridge:block-outside") ?? "[]")).toEqual([guardKey("html", "<button>+1</button>"), guardKey("html", "<i>second</i>")]);
  });

  it("counts an editable copy as outside when its organization is unknown or not the reader's (A15)", () => {
    const orgs = new Set(["org_acme"]);
    expect(copyOutside({ shared: { role: "editor" }, orgId: "org_acme" }, orgs)).toBe(false);
    expect(copyOutside({ shared: { role: "editor" }, orgId: "org_other" }, orgs)).toBe(true);
    expect(copyOutside({ shared: { role: "editor" } }, orgs)).toBe(true);
    expect(copyOutside({ shared: { role: "owner" } }, orgs)).toBe(false);
    expect(copyOutside({ shared: { role: "editor" }, orgId: "org_acme" }, null)).toBeNull();
  });

  it("counts a page as outside when it has no organization or one the reader is not in, never their own (A15)", () => {
    const orgs = new Set(["org_acme"]);
    expect(fromOutside({ orgId: "org_acme", viewerRole: "viewer" }, orgs)).toBe(false);
    expect(fromOutside({ orgId: "org_other", viewerRole: "editor" }, orgs)).toBe(true);
    expect(fromOutside({ orgId: null, viewerRole: "viewer" }, orgs)).toBe(true);
    expect(fromOutside({ orgId: null, viewerRole: "owner" }, orgs)).toBe(false);
  });

  it("shows the page read-only with its role, tables and images", async () => {
    await read();
    const article = host.querySelector("article")!;
    expect(article.querySelector("h1")?.textContent).toBe("Q4 roadmap");
    expect(article.textContent).toContain("Read only");
    expect(article.textContent).toContain("Editor");
    expect(article.querySelector("table")?.textContent).toContain("Shared pages");
    expect(article.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(article.querySelector("[contenteditable]")).toBeNull();
    expect(button("Duplicate to my space")).toBeDefined();
    expect(button("Open in browser")).toBeDefined();
  });

  it("names a public link reader's role as a public link", async () => {
    await read(ONBOARDING, { publicLink: true });
    expect(host.textContent).toContain("Public link");
    expect(host.textContent).not.toContain("Viewer");
  });

  it("copies the page to my space with a line saying where it came from", async () => {
    const onDuplicated = vi.fn<(pageId: string) => void>();
    await read(ROADMAP, { onDuplicated });
    await click("Duplicate to my space");
    expect(onDuplicated).toHaveBeenCalledTimes(1);
    const copy = mockReadPage(onDuplicated.mock.calls[0][0]);
    expect(copy.note.title).toBe("Q4 roadmap");
    expect(copy.markdown.startsWith("> Duplicated from Q4 roadmap\n\n")).toBe(true);
  });

  it("says Access removed when the page is no longer shared, on open or while open", async () => {
    mockRevokeShared(ONBOARDING);
    await read(ONBOARDING);
    expect(host.querySelector('[role="alert"] h2')?.textContent).toBe("Access removed");

    act(() => root.unmount());
    root = createRoot(host);
    const change = changes();
    await read(ROADMAP);
    expect(host.querySelector("h1")?.textContent).toBe("Q4 roadmap");
    await change({ artifactId: ROADMAP, pageId: "", reason: "access_revoked" });
    expect(host.querySelector('[role="alert"] h2')?.textContent).toBe("Access removed");
    expect(host.querySelector("article")).toBeNull();
  });

  it("offers the page on the web from Access removed, where a colleague can ask for access", async () => {
    setPagesOrigin("https://pages.bridge.test");
    const browser = vi.spyOn(externalLinks, "openInSystemBrowser").mockResolvedValue();
    mockRevokeShared(ONBOARDING);
    try {
      await read(ONBOARDING);
      expect(host.querySelector('[role="alert"] h2')?.textContent).toBe("Access removed");
      await click("Open in browser");
      expect(browser).toHaveBeenCalledWith(`https://pages.bridge.test/a/${ONBOARDING}`);
    } finally {
      setPagesOrigin(null);
    }
  });

  it("revalidates remotely revoked access on periodic refresh and focus without a synthetic notification", async () => {
    vi.useFakeTimers();
    await read(ROADMAP);
    expect(host.querySelector("h1")?.textContent).toBe("Q4 roadmap");

    mockRevokeShared(ROADMAP);
    await act(async () => { vi.advanceTimersByTime(SHARED_REFRESH_MS); });
    await settle();
    expect(host.querySelector('[role="alert"] h2')?.textContent).toBe("Access removed");
    expect(host.querySelector("article")).toBeNull();

    // Window focus after focusMinMs also catches remote revocation.
    act(() => root.unmount());
    root = createRoot(host);
    resetArtifactsMock();
    await read(ONBOARDING);
    expect(host.querySelector("h1")?.textContent).toBe("Onboarding notes");

    mockRevokeShared(ONBOARDING);
    await act(async () => { vi.advanceTimersByTime(SHARED_FOCUS_MIN_MS); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(host.querySelector('[role="alert"] h2')?.textContent).toBe("Access removed");
  });

  it("renders published child-page links, drawings, toggles and escaped-pipe database tables", async () => {
    const base = await bridgeApi.readArtifact(ROADMAP);
    const scene = '{"type":"excalidraw","version":2,"source":"bridge","elements":[{"id":"r1","type":"rectangle","x":0,"y":0,"width":10,"height":10,"version":1}],"appState":{},"files":{}}';
    const reading: ArtifactReading = {
      ...base,
      title: "Plan",
      markdown: [
        "Intro.",
        "",
        `<page url="bridge://a/${ONBOARDING}">Onboarding &amp; setup</page>`,
        "",
        "```excalidraw",
        scene,
        "```",
        "",
        "<details><summary>Details</summary>",
        "Inside toggle.",
        "</details>",
        "",
        "**Tasks**",
        "",
        "| Name | Status |",
        "| --- | --- |",
        "| Ship \\| it | Done |",
      ].join("\n"),
    };
    vi.spyOn(bridgeApi, "readArtifact").mockResolvedValue(reading);
    const onOpenArtifact = vi.fn();
    await read(ROADMAP, { onOpenArtifact });
    // Let lazy DrawingPreview resolve.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    await settle();

    const article = host.querySelector("article")!;
    // Child page link is navigable rather than literal <page> tag text.
    expect(article.textContent).not.toContain("<page");
    const childLink = article.querySelector<HTMLAnchorElement>(`a[href="bridge://a/${ONBOARDING}"]`);
    expect(childLink?.textContent).toBe("Onboarding & setup");
    await act(async () => { childLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    expect(onOpenArtifact).toHaveBeenCalledWith(`bridge://a/${ONBOARDING}`);

    // Drawing renders through DrawingPreview rather than a raw code fence.
    expect(article.querySelector("[data-drawing]")?.textContent).toContain("1 elements");
    expect(article.querySelector("pre code")).toBeNull();

    // Toggle renders as a disclosure block.
    expect(article.querySelector("details summary")?.textContent).toBe("Details");
    expect(article.querySelector("details")?.textContent).toContain("Inside toggle.");

    // Escaped pipe stays inside the first cell under the two Name/Status headers.
    const headers = [...article.querySelectorAll("table th")].map(node => node.textContent);
    const cells = [...article.querySelectorAll("table td")].map(node => node.textContent);
    expect(headers).toEqual(["Name", "Status"]);
    expect(cells).toEqual(["Ship | it", "Done"]);
  });

  it("splits a reading into Markdown runs and published Notes blocks", () => {
    expect(readingParts([
      "Intro",
      "",
      "![Chart](assets/0123456789abcdef.png)",
      `<page url="bridge://a/${ONBOARDING}">Next &amp; after</page>`,
      "```excalidraw",
      '{"elements":[]}',
      "```",
      "```md",
      "![Not extracted](assets/0123456789abcdef.png)",
      "```",
      "",
      "After ![inline](assets/0123456789abcdef.png)",
    ].join("\n"))).toEqual([
      { kind: "markdown", text: "Intro\n" },
      { kind: "image", alt: "Chart", shortHash: "0123456789abcdef" },
      { kind: "page", artifactId: ONBOARDING, title: "Next & after" },
      { kind: "drawing", body: '{"elements":[]}' },
      { kind: "markdown", text: "```md\n![Not extracted](assets/0123456789abcdef.png)\n```\n\nAfter ![inline](assets/0123456789abcdef.png)" },
    ]);
  });
});
