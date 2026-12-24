// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { CARD_HEIGHT, CARD_WIDTH, drawLinkCard, forgetSentCards, refreshLinkCard, watchLinkCards, wrapLines } from "./linkCard";
import { linkPicturePng } from "./themes/linkPicture";
import type { Artifact, ArtifactsChangedPayload } from "./types";

vi.mock("./themes/linkPicture", () => ({ linkPicturePng: vi.fn(async (theme: { colors: { canvas?: string } }) => `theme ${theme.colors.canvas}`) }));

const measure = (text: string) => text.length * 10;
const texts: string[] = [];

function fakeCanvas() {
  texts.length = 0;
  const ctx = { fillRect: vi.fn(), fillText: vi.fn((text: string) => texts.push(text)), measureText: (text: string) => ({ width: measure(text) }), font: "", fillStyle: "", textBaseline: "" };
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

describe("drawLinkCard", () => {
  it("draws a 1200x630 card with the title, summary and the Bridge mark only", () => {
    fakeCanvas();
    const canvas = drawLinkCard({ title: "Launch plan", summary: "What ships in Q1" });
    expect(canvas?.width).toBe(CARD_WIDTH);
    expect(canvas?.height).toBe(CARD_HEIGHT);
    expect(texts).toEqual(["Launch plan", "What ships in Q1", "Bridge"]);
  });

  it("answers null with no canvas", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    expect(drawLinkCard({ title: "T", summary: "" })).toBeNull();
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
    expect(texts[0]).toBe("New");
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
});
