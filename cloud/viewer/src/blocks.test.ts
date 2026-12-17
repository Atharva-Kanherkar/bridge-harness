import { describe, expect, it, vi } from "vitest";
import { blocksFor } from "./blocks";
import type { Reading } from "./boot";

const HASH = "a".repeat(64);
const ART = "art_ABCDEFGHIJKLMNOPQRSTUVWX";
const SANDBOX = "https://bridge-sandbox-staging.acct.workers.dev";
const priv = (role: string, extra: Partial<Extract<Reading, { mode: "private" }>> = {}): Reading => ({ mode: "private", artifactId: ART, role, title: "", currentVersion: HASH, version: HASH, history: false, sandboxOrigin: SANDBOX, ...extra });

describe("blocksFor", () => {
  it("runs no blocks without a sandbox host", () => {
    expect(blocksFor(priv("editor", { sandboxOrigin: null }), `/a/${ART}`, {})).toBeNull();
    expect(blocksFor({ mode: "public", title: "", currentVersion: HASH }, "/p/pub_x", {})).toBeNull();
  });

  it("asks commenters and editors before a shared write, never the owner or a read-only viewer", () => {
    const ask = (reading: Reading) => blocksFor(reading, `/a/${ART}`, {})!.consent("calc");
    expect(ask(priv("commenter"))).not.toBeNull();
    expect(ask(priv("editor"))).not.toBeNull();
    expect(ask(priv("viewer", { viewerSharedWrites: true }))).not.toBeNull();
    expect(ask(priv("viewer"))).toBeNull();
    expect(ask(priv("owner"))).toBeNull();
  });

  it("keeps a signed-in reader's state in the page's room", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ value: null, rev: 0 }), { status: 200 }));
    const blocks = blocksFor(priv("viewer"), `/a/${ART}`, {})!;
    expect(blocks.frame).toEqual({ origin: SANDBOX });
    await blocks.storage("calc").get("personal", "count");
    expect(fetcher).toHaveBeenCalledWith(`/api/a/${ART}/storage?block_id=calc&scope=personal&key=count`, { credentials: "same-origin" });
    fetcher.mockRestore();
  });

  it("keeps a public reader's state in the snapshot and this browser, with no request", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch");
    const blocks = blocksFor({ mode: "public", title: "", currentVersion: HASH, sandboxOrigin: SANDBOX }, "/p/pub_secret/", { calc: { count: "7" } })!;
    expect(blocks.consent("calc")).toBeNull();
    expect(await blocks.storage("calc").get("shared", "count")).toEqual({ value: "7", rev: 1 });
    await expect(blocks.storage("calc").set("shared", "count", "8", null)).rejects.toMatchObject({ code: "sign_in_required" });
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRestore();
  });
});
