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
    expect(readBoot(docWith(JSON.stringify({ mode: "public", title: "T", currentVersion: HASH })))).toEqual({ mode: "public", title: "T", currentVersion: HASH });
    expect(readBoot(docWith(JSON.stringify({ mode: "no_access", canRequest: true, artifactId: ART })))).toEqual({ mode: "no_access", canRequest: true, artifactId: ART });
    expect(readBoot(docWith(JSON.stringify({ mode: "signed_out", signIn: "https://evil.example" })))).toEqual({ mode: "signed_out", signIn: "/auth/start" });
    expect(readBoot(docWith(JSON.stringify({ mode: "invite", token: "ainv_x" })))).toEqual({ mode: "invite" });
    expect(readBoot(docWith(JSON.stringify({ mode: "public", currentVersion: "../x" })))).toBeNull();
    expect(readBoot(docWith("{"))).toBeNull();
    expect(readBoot(docWith(JSON.stringify({ mode: "admin" })))).toBeNull();
    expect(readBoot(document.implementation.createHTMLDocument())).toBeNull();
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
