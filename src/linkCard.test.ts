// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { CARD_HEIGHT, CARD_WIDTH, firstLinkCard, forgetSentCards, refreshLinkCard, watchLinkCards, wrapLines } from "./linkCard";
import { drawNoteCard, sceneOf } from "./notePicture";
import { linkPicturePng } from "./themes/linkPicture";
import type { Artifact, ArtifactsChangedPayload } from "./types";

vi.mock("./themes/linkPicture", async original => ({ ...await original<object>(), linkPicturePng: vi.fn(async (theme: { colors: { canvas?: string } }) => `theme ${theme.colors.canvas}`) }));

const measure = (text: string) => text.length * 10;
const texts: string[] = [];

function fakeCanvas() {
  texts.length = 0;
  const ctx = { canvas: document.createElement("canvas"), createLinearGradient: () => ({ addColorStop() {} }), drawImage: vi.fn(), fillRect: vi.fn(), fillText: vi.fn((text: string) => texts.push(text)), measureText: (text: string) => ({ width: measure(text) }), font: "", fillStyle: "", textBaseline: "" };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
}

const artifact = (patch: Partial<Artifact> = {}) => ({ id: "art_1", title: "Launch plan", summary: "What ships", publicLinkRole: "viewer", publicLinkSuspended: false, viewerRole: "owner", ...patch }) as Artifact;

beforeEach(() => { forgetSentCards(); vi.mocked(linkPicturePng).mockClear(); });
afterEach(() => vi.restoreAllMocks());

describe("wrapLines", () => {
  it("wraps by width and cuts the last line with an ellipsis", () => {
    expect(wrapLines(measure, "one two three", 80, 3)).toEqual(["one two", "three"]);
    const cut = wrapLines(measure, "aaa bbb ccc ddd eee fff", 70, 2);
    expect(cut).toHaveLength(2);
    expect(cut[1]?.endsWith("…")).toBe(true);
    expect(cut.every(line => measure(line) <= 70)).toBe(true);
    expect(wrapLines(measure, "  ", 80, 3)).toEqual([]);
  });

  it("breaks a word wider than the line by code points and never splits a surrogate pair", () => {
    const long = wrapLines(measure, "計画".repeat(100), 300, 3);
    expect(long).toHaveLength(3);
    expect(long.every(line => measure(line) <= 300)).toBe(true);
    expect(long[2]?.endsWith("…")).toBe(true);
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const emoji = wrapLines(measure, "ab😀😀😀 cd ef", 60, 1);
    expect(emoji).toHaveLength(1);
    expect(measure(emoji[0]!)).toBeLessThanOrEqual(60);
    expect(lone.test(emoji[0]!)).toBe(false);
    expect(emoji[0]).toBe("ab😀…");
  });
});

describe("drawNoteCard", () => {
  const draw = (title: string, summary: string) => drawNoteCard({ id: "art_1", title, summary }, sceneOf("art_1"), null);

  it("writes the title, the summary and Bridge, and nothing else", () => {
    fakeCanvas();
    expect(draw("Launch plan", "What ships in Q1")).not.toBeNull();
    expect([...texts].sort()).toEqual(["Bridge", "Launch plan", "What ships in Q1"]);
    expect([CARD_WIDTH, CARD_HEIGHT]).toEqual([1200, 630]);
  });

  it("names a page without a title, and cuts a very long one", () => {
    fakeCanvas();
    draw(" ", "");
    expect(texts).toContain("Untitled");
    texts.length = 0;
    draw("word ".repeat(200), "");
    expect(texts.filter(text => text !== "Bridge")).toHaveLength(3);
    expect(texts.some(text => text.endsWith("…"))).toBe(true);
  });

  it("answers null with no canvas", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    expect(draw("T", "")).toBeNull();
  });

  it("keeps a page's scene, and does not give every page the same one", () => {
    expect(sceneOf("art_1")).toBe(sceneOf("art_1"));
    expect(new Set(Array.from({ length: 60 }, (_, index) => sceneOf(`art_${index}`).id)).size).toBe(6);
  });
});

describe("refreshLinkCard", () => {
  it("uploads once per title and summary, only for a public link its owner manages", async () => {
    fakeCanvas();
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
    await refreshLinkCard(artifact({ publicLinkRole: null }));
    await refreshLinkCard(artifact({ publicLinkSuspended: true }));
    await refreshLinkCard(artifact({ viewerRole: "editor" }));
    expect(put).not.toHaveBeenCalled();
    await refreshLinkCard(artifact());
    await refreshLinkCard(artifact());
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith("art_1", "iVBORw0KGgo=");
    await refreshLinkCard(artifact({ title: "Launch plan v2" }));
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("swallows a failure and tries again next time", async () => {
    fakeCanvas();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(artifact());
    await expect(refreshLinkCard(artifact())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    await refreshLinkCard(artifact());
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("sends nothing under takedown", async () => {
    fakeCanvas();
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
    await refreshLinkCard(artifact({ takedown: { reason: "abuse" } as Artifact["takedown"] }));
    expect(put).not.toHaveBeenCalled();
  });

  it("sends only the newer of two quick refreshes", async () => {
    fakeCanvas();
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
    await Promise.all([refreshLinkCard(artifact({ title: "Old" })), refreshLinkCard(artifact({ title: "New" }))]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(texts).toContain("New");
    expect(texts).not.toContain("Old");
  });

  it("keeps a newer card's entry when an older upload fails after it was claimed", async () => {
    fakeCanvas();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail!: (cause: Error) => void;
    const put = vi
      .spyOn(bridgeApi, "putArtifactOgImage")
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValue(artifact());
    const older = refreshLinkCard(artifact({ title: "Old" }));
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const newer = refreshLinkCard(artifact({ title: "New" }));
    fail(new Error("offline"));
    await Promise.all([older, newer]);
    expect(put).toHaveBeenCalledTimes(2);
    // The failed older card did not evict the newer one, so it is not sent again.
    await refreshLinkCard(artifact({ title: "New" }));
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("shows the theme on a theme's page, whoever asks, and sends it again when only the theme changed", async () => {
    fakeCanvas();
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
    const page = (canvas: string) => ({ markdown: `A color theme for Bridge.\n\n\`\`\`bridge-theme\n${JSON.stringify({ version: 1, name: "Night", appearance: "dark", colors: { canvas } })}\n\`\`\`\n` }) as never;
    const read = vi.spyOn(bridgeApi, "readNotePage").mockResolvedValue(page("#101418"));
    const night = artifact({ pageId: "page_1", title: "Night" });
    await refreshLinkCard(night);
    await refreshLinkCard(night);
    read.mockResolvedValue(page("#201010"));
    await refreshLinkCard(night);
    expect(put.mock.calls).toEqual([["art_1", "theme #101418"], ["art_1", "theme #201010"]]);
    expect(texts, "no text card").toEqual([]);
  });

  it("gives any other page the text card, also one whose theme Bridge cannot read", async () => {
    fakeCanvas();
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
    const read = vi.spyOn(bridgeApi, "readNotePage").mockResolvedValue({ markdown: "What ships" } as never);
    await refreshLinkCard(artifact({ pageId: "page_1" }));
    read.mockResolvedValue({ markdown: "```bridge-theme\n{}\n```" } as never);
    await refreshLinkCard(artifact({ pageId: "page_1" }));
    expect(put.mock.calls.map(([, png]) => png)).toEqual(["iVBORw0KGgo=", "iVBORw0KGgo="]);
    expect(linkPicturePng).not.toHaveBeenCalled();
  });

  it("keeps the card there is when the page cannot be read", async () => {
    fakeCanvas();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
    vi.spyOn(bridgeApi, "readNotePage").mockRejectedValue(new Error("busy"));
    await refreshLinkCard(artifact({ pageId: "page_1" }));
    expect(put).not.toHaveBeenCalled();
  });
});

describe("watchLinkCards", () => {
  async function watching() {
    let send!: (payload: ArtifactsChangedPayload) => void;
    const unlisten = vi.fn();
    vi.spyOn(bridgeApi, "onArtifactsChanged").mockImplementation(async handler => { send = handler; return unlisten; });
    const stop = watchLinkCards();
    await Promise.resolve();
    return { stop, unlisten, change: (reason: ArtifactsChangedPayload["reason"]) => send({ artifactId: "art_1", pageId: "page_1", reason }) };
  }

  it("draws the card when an agent publishes or an approval turns the link on, with no panel open", async () => {
    fakeCanvas();
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
    const read = vi.spyOn(bridgeApi, "pageArtifact").mockResolvedValue(artifact());
    const { change, stop, unlisten } = await watching();
    change("shared");
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    read.mockResolvedValue(artifact({ summary: "A new first paragraph" }));
    change("published");
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(texts).toContain("A new first paragraph");
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("reads nothing for a change that leaves the card alone", async () => {
    const read = vi.spyOn(bridgeApi, "pageArtifact").mockResolvedValue(artifact());
    const { change } = await watching();
    change("versions_changed");
    change("deleted");
    expect(read).not.toHaveBeenCalled();
  });

  it("draws a card again when a title comes back after a failed upload", async () => {
    fakeCanvas();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValueOnce(artifact()).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(artifact());
    await refreshLinkCard(artifact());
    await refreshLinkCard(artifact({ title: "Renamed" }));
    await refreshLinkCard(artifact());
    expect(put).toHaveBeenCalledTimes(3);
  });

  it("draws the cards that are missing after a start, once, and remembers them over the next", async () => {
    vi.useFakeTimers();
    try {
      fakeCanvas();
      const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockResolvedValue(artifact());
      vi.spyOn(bridgeApi, "accountStatus").mockResolvedValue({ state: "signed_in" } as never);
      const list = vi.spyOn(bridgeApi, "listArtifacts").mockImplementation(async (_, cursor) => (cursor
        ? { artifacts: [artifact({ id: "art_3" })], nextCursor: null }
        : { artifacts: [artifact(), artifact({ id: "art_2", publicLinkRole: null })], nextCursor: "more" }) as never);
      const { stop } = await watching();
      expect(list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => expect(put.mock.calls.map(([id]) => id)).toEqual(["art_1", "art_3"]));
      stop();
      await watching();
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(4));
      expect(put).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("firstLinkCard", () => {
  it("gives up waiting for an upload that hangs", async () => {
    vi.useFakeTimers();
    try {
      fakeCanvas();
      vi.spyOn(bridgeApi, "putArtifactOgImage").mockReturnValue(new Promise(() => {}));
      let done = false;
      void firstLinkCard(artifact()).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(7_000);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
