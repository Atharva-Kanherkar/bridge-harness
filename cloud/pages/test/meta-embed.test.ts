import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tokenHash } from "../../src/artifact-tokens";
import type { PagesEnv } from "../src/env";
import { publicRoute } from "../src/public";
import { SESSION_COOKIE, sign, type WebSession } from "../src/tickets";
import { seedArtifact, seedAsset } from "./seed";

const ORIGIN = "https://pages.test";
const get = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
const nowS = () => Math.floor(Date.now() / 1000);

async function sessionFor(personId: string): Promise<string> {
  const session: WebSession = { typ: "web_sess", personId, sid: `session_${personId.slice(-6)}`, email: `${personId}@example.org`, emailVerified: true, iat: nowS(), exp: nowS() + 3600 };
  return `${SESSION_COOKIE}=${await sign(env, session)}`;
}

/** Every `<meta>` in the head, by its `property` or `name`. */
function metaOf(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of html.matchAll(/<meta (?:property|name)="([^"]+)" content="([^"]*)">/g)) out[match[1] ?? ""] = match[2] ?? "";
  return out;
}

const bootOf = (html: string) => JSON.parse(html.match(/id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null") as Record<string, unknown>;

const GENERIC = {
  "og:site_name": "Bridge",
  "og:title": "A private page",
  "og:description": "Sign in to Bridge to read it.",
  "og:image": `${ORIGIN}/og-private.png`,
  "twitter:card": "summary_large_image",
};

/** A page whose card shows on /a/, and does not after `sql` ran. */
const change = async (sql: string, options: Parameters<typeof seedArtifact>[0] = {}) => {
  const seeded = await seedArtifact({ title: "Secret roadmap", ...options });
  expect(metaOf(await (await get(`/a/${seeded.artifactId}`)).text())["og:title"]).toBe("Secret roadmap");
  await env.DB.prepare(sql).bind(sql.includes("organizations") ? seeded.orgId : seeded.artifactId).run();
  expect(metaOf(await (await get(`/a/${seeded.artifactId}`)).text()), sql).toMatchObject(GENERIC);
};

describe("link cards", () => {
  it("gives a public link the page's title, summary and the fallback image", async () => {
    const seeded = await seedArtifact({ title: "Launch plan", summary: "What ships in Q1" });
    const meta = metaOf(await (await get(`/p/${seeded.token}`)).text());
    expect(meta).toMatchObject({
      description: "What ships in Q1",
      "og:type": "article",
      "og:title": "Launch plan",
      "og:description": "What ships in Q1",
      "og:image": `${ORIGIN}/og-default.png?v=2`,
      "og:image:width": "1200",
      "og:image:height": "630",
      "twitter:card": "summary_large_image",
      "twitter:title": "Launch plan",
      "twitter:image": `${ORIGIN}/og-default.png?v=2`,
    });
  });

  it("escapes a hostile title and summary and strips control characters", async () => {
    const seeded = await seedArtifact({ title: `"><script>alert(1)</script>\u0007`, summary: `x"><img src=x onerror=alert(2)>\u0000` });
    const html = await (await get(`/p/${seeded.token}`)).text();
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    // oxlint-disable-next-line no-control-regex
    expect(html).not.toMatch(/[\u0000\u0007]/);
    const meta = metaOf(html);
    expect(meta["og:title"]).toBe("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(meta["og:description"]).toBe("x&quot;&gt;&lt;img src=x onerror=alert(2)&gt;");
  });

  it("caps the card title and summary", async () => {
    const seeded = await seedArtifact({ title: "t".repeat(300), summary: "s".repeat(500) });
    const meta = metaOf(await (await get(`/p/${seeded.token}`)).text());
    expect(meta["og:title"]).toHaveLength(120);
    expect(meta["og:description"]).toHaveLength(200);
  });

  it("gives a page with no public link the generic card, signed out and in", async () => {
    const seeded = await seedArtifact({ title: "Secret roadmap", summary: "Acquisition of Initech", link: false });
    const signedOut = await (await get(`/a/${seeded.artifactId}`)).text();
    const signedIn = await (await get(`/a/${seeded.artifactId}`, { headers: { cookie: await sessionFor(seeded.personId) } })).text();
    for (const html of [signedOut, signedIn]) {
      const meta = metaOf(html);
      expect(meta).toMatchObject(GENERIC);
      expect(meta.description).toBe(GENERIC["og:description"]);
      expect(Object.values(meta).join(" ")).not.toMatch(/Secret roadmap|Initech/);
    }
    expect(signedOut).not.toMatch(/Secret roadmap|Initech/);
    // The same answer as for an id that names nothing.
    expect(metaOf(await (await get(`/a/art_${"z".repeat(24)}`)).text())).toEqual(metaOf(signedOut));
  });

  it("shows a page's own card on /a/ while anyone may read it, and never the token", async () => {
    const seeded = await seedArtifact({ title: "Launch plan", summary: "What ships in Q1" });
    const html = await (await get(`/a/${seeded.artifactId}`)).text();
    expect(metaOf(html)).toMatchObject({ "og:title": "Launch plan", "og:description": "What ships in Q1", "og:image": `${ORIGIN}/og-default.png?v=2` });
    expect(html).not.toContain(seeded.token);
    expect(bootOf(html), "reading it here still takes signing in").toEqual({ mode: "signed_out", signIn: expect.stringContaining("/auth/start") });
  });

  it("goes back to the generic card when the public link stops counting", async () => {
    await change("UPDATE artifacts SET public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL WHERE id = ?1");
    await change("UPDATE artifacts SET current_version = NULL WHERE id = ?1");
    await change("UPDATE artifacts SET takedown_at = '2026-12-12T00:00:00.000Z', takedown_by = created_by WHERE id = ?1");
    await change(`UPDATE organizations SET policy = '{"artifacts":"on","artifact_audiences":["people"]}' WHERE id = ?1`, { org: true, policy: { artifacts: "on", artifact_audiences: ["people", "public_link"] } });
  });

  it("gives an invite link a card of its own that names nothing", async () => {
    const response = await get(`/i/ainv_${"x".repeat(43)}`);
    expect(response.status).toBe(200);
    expect(metaOf(await response.text())).toMatchObject({ ...GENERIC, "og:title": expect.stringContaining("invited"), "og:description": "Sign in to open it." });
  });
});

describe("the public embed", () => {
  it("serves the page framable by any site, with the link's cache tags and no referrer", async () => {
    const seeded = await seedArtifact({ title: "Launch plan" });
    const page = await get(`/p/${seeded.token}`);
    const embed = await get(`/p/${seeded.token}/embed`);
    expect(embed.status).toBe(200);
    const h = Object.fromEntries(embed.headers);
    expect(h["content-security-policy"]).toContain("frame-ancestors *");
    expect(h["content-security-policy"]).not.toContain("frame-ancestors 'none'");
    expect(h["content-security-policy"]).toContain("script-src 'self'");
    expect(h["x-frame-options"]).toBeUndefined();
    expect(h["referrer-policy"]).toBe("no-referrer");
    expect(h["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
    expect(h["cache-control"]).toBe(page.headers.get("cache-control"));
    expect(h["cache-tag"]).toBe(page.headers.get("cache-tag"));
    expect(h.etag).not.toBe(page.headers.get("etag"));
    expect(embed.headers.has("set-cookie")).toBe(false);
    const html = await embed.text();
    expect(bootOf(html)).toEqual({ mode: "public", title: "Launch plan", currentVersion: seeded.version, sandboxOrigin: null, embed: true });
    expect(bootOf(await page.text()).embed).toBeUndefined();
  });

  it("runs no interactive blocks, though the page does", async () => {
    const seeded = await seedArtifact();
    const target = { ...(env as unknown as PagesEnv), SANDBOX_ORIGIN: "https://sb.example" };
    const open = async (path: string, parts: string[]) => {
      const url = new URL(`${ORIGIN}${path}`);
      const response = await publicRoute(new Request(url), target, url, parts);
      return { csp: response.headers.get("content-security-policy") ?? "", boot: bootOf(await response.text()) };
    };
    const page = await open(`/p/${seeded.token}`, [seeded.token]);
    expect(page.csp).toContain("frame-src https://sb.example;");
    expect(page.boot.sandboxOrigin).toBe("https://sb.example");
    const embed = await open(`/p/${seeded.token}/embed`, [seeded.token, "embed"]);
    expect(embed.csp).not.toContain("frame-src");
    expect(embed.csp).toContain("frame-ancestors *");
    expect(embed.boot).toMatchObject({ sandboxOrigin: null, embed: true });
  });

  it("answers a matching ETag with 304 and the embed's own headers", async () => {
    const seeded = await seedArtifact();
    const first = await get(`/p/${seeded.token}/embed`);
    const again = await get(`/p/${seeded.token}/embed`, { headers: { "if-none-match": first.headers.get("etag") ?? "" } });
    expect(again.status).toBe(304);
    expect(again.headers.get("content-security-policy")).toContain("frame-ancestors *");
    expect(again.headers.get("x-frame-options")).toBeNull();
  });

  it("refuses extra path parts and sends a query string to the bare path", async () => {
    const seeded = await seedArtifact();
    expect((await get(`/p/${seeded.token}/embed/x`)).status).toBe(404);
    const moved = await get(`/p/${seeded.token}/embed?utm_source=x`);
    expect(moved.status).toBe(301);
    expect(moved.headers.get("location")).toBe(`/p/${seeded.token}/embed`);
  });

  it("stops for a reset link, an unpublish, a takedown and an organization that turns public links off", async () => {
    const reset = await seedArtifact();
    await env.DB.prepare("UPDATE artifacts SET public_token_hash = ?2 WHERE id = ?1").bind(reset.artifactId, await tokenHash(`pub_${"r".repeat(43)}`)).run();
    const unpublished = await seedArtifact();
    await env.DB.prepare("UPDATE artifacts SET current_version = NULL WHERE id = ?1").bind(unpublished.artifactId).run();
    const takenDown = await seedArtifact();
    await env.DB.prepare("UPDATE artifacts SET takedown_at = '2026-12-12T00:00:00.000Z', takedown_by = ?2 WHERE id = ?1").bind(takenDown.artifactId, takenDown.personId).run();
    const org = await seedArtifact({ org: true, policy: { artifacts: "on", artifact_audiences: ["people", "public_link"] } });
    expect((await get(`/p/${org.token}/embed`)).status).toBe(200);
    await env.DB.prepare("UPDATE organizations SET policy = ?2 WHERE id = ?1").bind(org.orgId, JSON.stringify({ artifacts: "on", artifact_audiences: ["people"] })).run();
    for (const seeded of [reset, unpublished, takenDown, org]) {
      const response = await get(`/p/${seeded.token}/embed`);
      expect([response.status, response.headers.get("cache-control"), await response.text()]).toEqual([404, "public, max-age=0, s-maxage=5", "Not found"]);
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  it("does not exist on /a/, even for the owner", async () => {
    const seeded = await seedArtifact();
    const response = await get(`/a/${seeded.artifactId}/embed`, { headers: { cookie: await sessionFor(seeded.personId) } });
    expect(response.status).toBe(404);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("frame headers", () => {
  it("refuse framing on every /a/ and non-embed /p/ answer", async () => {
    const seeded = await seedArtifact();
    const image = await seedAsset(seeded);
    const cookie = await sessionFor(seeded.personId);
    const paths: [string, RequestInit?][] = [
      [`/p/${seeded.token}`],
      [`/p/${seeded.token}/pointer`],
      [`/p/${seeded.token}/bundle/${seeded.version}.json`],
      [`/p/${seeded.token}/assets/${image}`],
      [`/p/pub_${"x".repeat(43)}`],
      [`/p/${seeded.token}/embedx`],
      [`/a/${seeded.artifactId}`],
      [`/a/${seeded.artifactId}`, { headers: { cookie } }],
      [`/a/${seeded.artifactId}/pointer`, { headers: { cookie } }],
    ];
    for (const [path, init] of paths) {
      const response = await get(path, init);
      expect.soft(response.headers.get("x-frame-options"), path).toBe("DENY");
      expect.soft(response.headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
    }
  });
});

async function withImage() {
  const seeded = await seedArtifact({ title: "Launch plan", summary: "What ships in Q1" });
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.PAGES_BUCKET.put(`artifacts/${seeded.artifactId}/og/${sha}.png`, bytes);
  await env.DB.prepare("UPDATE artifacts SET og_image_hash = ?2 WHERE id = ?1").bind(seeded.artifactId, sha).run();
  return { seeded, sha, bytes };
}

describe("the captured preview image (A10 part 3)", () => {
  it("names the link's own image in the card, and under /a/ without the token", async () => {
    const { seeded, sha } = await withImage();
    const meta = metaOf(await (await get(`/p/${seeded.token}`)).text());
    expect(meta["og:image"]).toBe(`${ORIGIN}/p/${seeded.token}/og/${sha}.png`);
    expect(meta["twitter:image"]).toBe(`${ORIGIN}/p/${seeded.token}/og/${sha}.png`);
    const path = `/a/${seeded.artifactId}/og/${sha}.png`;
    expect(metaOf(await (await get(`/a/${seeded.artifactId}`)).text())["og:image"]).toBe(`${ORIGIN}${path}`);
    const image = await get(path);
    expect([image.status, image.headers.get("content-type")]).toEqual([200, "image/png"]);
    expect((await get(`/a/${seeded.artifactId}/og/${"0".repeat(64)}.png`)).status).toBe(404);
    await env.DB.prepare("UPDATE artifacts SET public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL WHERE id = ?1").bind(seeded.artifactId).run();
    expect((await get(path)).status, "gone with the link").toBe(404);
  });

  it("serves the image to any origin's unfurler, and only the current one", async () => {
    const { seeded, sha, bytes } = await withImage();
    const response = await get(`/p/${seeded.token}/og/${sha}.png`);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toContain("s-maxage=30");
    expect(response.headers.get("cache-tag")).toContain(`a:${seeded.artifactId}`);
    expect((await get(`/p/${seeded.token}/og/${"0".repeat(64)}.png`)).status).toBe(404);
    expect((await get(`/p/${seeded.token}/og/${sha}`)).status).toBe(404);
    expect((await get(`/p/pub_${"y".repeat(43)}/og/${sha}.png`)).status).toBe(404);
    await env.DB.prepare("UPDATE artifacts SET public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL WHERE id = ?1").bind(seeded.artifactId).run();
    expect((await get(`/p/${seeded.token}/og/${sha}.png`)).status).toBe(404);
  });

  it("changes the page's ETag when the image changes", async () => {
    const seeded = await seedArtifact();
    const before = (await get(`/p/${seeded.token}`)).headers.get("etag");
    await env.DB.prepare("UPDATE artifacts SET og_image_hash = ?2 WHERE id = ?1").bind(seeded.artifactId, "a".repeat(64)).run();
    const after = (await get(`/p/${seeded.token}`)).headers.get("etag");
    expect(after).not.toBe(before);
  });
});
