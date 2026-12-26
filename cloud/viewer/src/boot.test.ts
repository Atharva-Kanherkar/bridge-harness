// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readBoot, routesFor } from "./boot";

const HASH = "a".repeat(64);
const ART = "art_ABCDEFGHIJKLMNOPQRSTUVWX";

function docWith(json: string): Document {
  const doc = document.implementation.createHTMLDocument();
  const script = doc.createElement("script");
  script.type = "application/json";
  script.id = "bridge-boot";
  script.textContent = json;
  doc.head.append(script);
  return doc;
}

describe("readBoot", () => {
  it("reads each mode and refuses malformed boot data", () => {
    expect(readBoot(docWith(JSON.stringify({ mode: "public", title: "T", currentVersion: HASH })))).toEqual({ mode: "public", title: "T", currentVersion: HASH, sandboxOrigin: null });
    expect(readBoot(docWith(JSON.stringify({ mode: "no_access", canRequest: true, artifactId: ART })))).toEqual({ mode: "no_access", canRequest: true, artifactId: ART });
    expect(readBoot(docWith(JSON.stringify({ mode: "signed_out", signIn: "https://evil.example" })))).toEqual({ mode: "signed_out", signIn: "/auth/start" });
    expect(readBoot(docWith(JSON.stringify({ mode: "invite", token: "ainv_x" })))).toEqual({ mode: "invite" });
    expect(readBoot(docWith(JSON.stringify({ mode: "public", currentVersion: "../x" })))).toBeNull();
    expect(readBoot(docWith("{"))).toBeNull();
    expect(readBoot(docWith(JSON.stringify({ mode: "admin" })))).toBeNull();
    expect(readBoot(document.implementation.createHTMLDocument())).toBeNull();
  });

  it("reads the interactive blocks' host only when it is a safe origin", () => {
    const read = (fields: Record<string, unknown>) => readBoot(docWith(JSON.stringify({ mode: "private", artifactId: ART, role: "commenter", title: "T", currentVersion: HASH, version: HASH, ...fields })));
    expect(read({ sandboxOrigin: "https://bridge-sandbox-staging.acct.workers.dev", viewerSharedWrites: true })).toMatchObject({ sandboxOrigin: "https://bridge-sandbox-staging.acct.workers.dev", viewerSharedWrites: true });
    expect(read({ sandboxOrigin: "http://localhost:8789" })).toMatchObject({ sandboxOrigin: "http://localhost:8789", viewerSharedWrites: false });
    for (const bad of ["http://evil.example", "https://a.example/frame", "javascript:alert(1)", "https://A.example", 7]) expect(read({ sandboxOrigin: bad }), String(bad)).toMatchObject({ sandboxOrigin: null });
    expect(readBoot(docWith(JSON.stringify({ mode: "public", title: "T", currentVersion: HASH, sandboxOrigin: "https://s.example" })))).toMatchObject({ sandboxOrigin: "https://s.example" });
  });

  it("marks an embed only for a literal true", () => {
    const read = (embed: unknown) => readBoot(docWith(JSON.stringify({ mode: "public", title: "T", currentVersion: HASH, embed })));
    expect(read(true)).toEqual({ mode: "public", title: "T", currentVersion: HASH, sandboxOrigin: null, embed: true });
    for (const other of ["true", 1, null, {}]) expect(read(other), String(other)).not.toHaveProperty("embed");
    expect(routesFor({ mode: "public", title: "", currentVersion: HASH, embed: true }, "/p/pub_token/embed").bundle).toBe(`/p/pub_token/bundle/${HASH}.json`);
  });

  it("finds the bundle and images under the page's own route", () => {
    const pub = routesFor({ mode: "public", title: "", currentVersion: HASH }, "/p/pub_token/");
    expect(pub.bundle).toBe(`/p/pub_token/bundle/${HASH}.json`);
    expect(pub.asset("b".repeat(64))).toBe(`/p/pub_token/assets/${"b".repeat(64)}`);
    const old = "c".repeat(64);
    const priv = routesFor({ mode: "private", artifactId: ART, role: "viewer", title: "", currentVersion: HASH, version: old, history: true }, `/a/${ART}/v/${old}`);
    expect(priv.bundle).toBe(`/a/${ART}/bundle/${old}.json`);
  });
});
