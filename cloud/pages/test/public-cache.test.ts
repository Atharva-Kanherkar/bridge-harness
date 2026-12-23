import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PagesEnv } from "../src/env";
import { publicRoute } from "../src/public";
import { hex, seedArtifact, seedAsset, seedVersion } from "./seed";

const get = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`https://pages.test${path}`, init));

describe("public links", () => {
  it("serves the page with cache, tag and security headers, and no cookie", async () => {
    const seeded = await seedArtifact({ title: "Launch plan", summary: "What ships" });
    const response = await get(`/p/${seeded.token}`, { headers: { cookie: "bridge_web_session=abc", authorization: "Bearer x" } });
    expect(response.status).toBe(200);
    const h = Object.fromEntries(response.headers);
    expect(h["cache-control"]).toBe("public, max-age=0, s-maxage=30, must-revalidate, no-transform");
    expect(h["cache-tag"]).toMatch(new RegExp(`^a:${seeded.artifactId},pt:[0-9a-f]{16},org:personal$`));
    expect(h["referrer-policy"]).toBe("same-origin");
    expect(h["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["content-security-policy"]).toContain("script-src 'self'");
    expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(h.etag).toMatch(new RegExp(`^"p-${seeded.version}-[0-9a-f]{12}-og0"$`));
    expect(response.headers.has("set-cookie")).toBe(false);
    const html = await response.text();
    expect(html).toContain("<title>Launch plan</title>");
    expect(html).toContain('content="What ships"');
    expect(html.match(/<title>/g)).toHaveLength(1);
    const boot = JSON.parse(html.match(/<script type="application\/json" id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null");
    expect(boot).toEqual({ mode: "public", title: "Launch plan", currentVersion: seeded.version, sandboxOrigin: null });
  });

  it("escapes a hostile title in the head and the boot data", async () => {
    const title = `</script><img src=x onerror=alert(1)>"'&`;
    const seeded = await seedArtifact({ title, summary: `"><script>alert(2)</script>` });
    const html = await (await get(`/p/${seeded.token}`)).text();
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>alert(2)");
    expect(html).toContain("&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;");
    const raw = html.match(/id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "";
    expect(raw).not.toContain("<");
    expect(JSON.parse(raw).title).toBe(title);
  });

  it("answers 304 to a matching ETag and keeps the tags", async () => {
    const seeded = await seedArtifact();
    const first = await get(`/p/${seeded.token}/bundle/${seeded.version}.json`);
    const etag = first.headers.get("etag") ?? "";
    const again = await get(`/p/${seeded.token}/bundle/${seeded.version}.json`, { headers: { "if-none-match": etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get("cache-tag")).toBe(first.headers.get("cache-tag"));
    expect(again.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=30, must-revalidate, no-transform");
  });

  it("lets the edge keep a shared color theme whole, so a popular one runs nothing here", async () => {
    // The largest theme Bridge shares.
    const body = JSON.stringify({ version: 1, name: "Night", appearance: "dark", colors: { canvas: "#101418" } }).padEnd(64 * 1024);
    const seeded = await seedArtifact({ title: "Night" });
    const version = await seedVersion(seeded, { current: true, markdown: `\`\`\`bridge-theme\n${body}\n\`\`\`\n` });
    for (const path of [`/p/${seeded.token}`, `/p/${seeded.token}/bundle/${version}.json`]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      // Shared caches keep it, no cookie or Vary splits it, and a tag stops it.
      expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=30, must-revalidate, no-transform");
      expect([response.headers.has("set-cookie"), response.headers.get("vary")]).toEqual([false, null]);
      expect(response.headers.get("cache-tag")).toContain(`a:${seeded.artifactId}`);
      await response.text();
    }
    // Shared, but not in public: signed out there is no page, and nothing says so.
    const shut = await seedArtifact({ title: "Secret theme", link: false });
    expect((await get(`/p/${shut.token}`)).status).toBe(404);
    expect(await (await get(`/a/${shut.artifactId}`)).text()).not.toContain("Secret theme");
  });

  it("sends a query string to the bare path once, so it never splits the cache", async () => {
    const seeded = await seedArtifact();
    const response = await get(`/p/${seeded.token}?utm_source=abc&fbclid=xyz`, { redirect: "manual" });
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe(`/p/${seeded.token}`);
  });

  it("gives an opaque pointer with no artifact id", async () => {
    const seeded = await seedArtifact({ title: "T", summary: "S" });
    const response = await get(`/p/${seeded.token}/pointer`);
    // Never cached: the viewer reads it to find a newer version.
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("cache-tag")).toBeNull();
    const pointer = await response.json<Record<string, unknown>>();
    expect(pointer).toMatchObject({ artifact_id: null, mode: "public", role: "viewer", title: "T", summary: "S", current_version: seeded.version });
    expect(JSON.stringify(pointer)).not.toContain(seeded.artifactId);
  });

  it("serves the current bundle only", async () => {
    const seeded = await seedArtifact();
    const current = await get(`/p/${seeded.token}/bundle/${seeded.version}.json`);
    expect(current.status).toBe(200);
    expect(await current.text()).toBe(seeded.bundle);
    const old = hex(999_999);
    await env.PAGES_BUCKET.put(`artifacts/${seeded.artifactId}/versions/${old}.json`, "{}");
    // Another version's bytes are never served: it points to the current one.
    const moved = await get(`/p/${seeded.token}/bundle/${old}.json`, { redirect: "manual" });
    expect(moved.status).toBe(302);
    expect(moved.headers.get("location")).toBe(`/p/${seeded.token}/bundle/${seeded.version}.json`);
    expect(await moved.text()).toBe("");
    expect((await get(`/p/${seeded.token}/bundle/not-a-hash.json`)).status).toBe(404);
  });

  it("opens the current page from a shell cached before a republish", async () => {
    const seeded = await seedArtifact();
    // Only the shell is cached, on V1; nobody fetched its bundle.
    const shell = await (await get(`/p/${seeded.token}`)).text();
    const boot = JSON.parse(shell.match(/id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null") as { currentVersion: string };
    expect(boot.currentVersion).toBe(seeded.version);
    const v2 = await seedVersion(seeded, { current: true, markdown: "# V2" });
    // The stale shell asks for V1's bundle and is sent to V2's.
    const stale = await get(`/p/${seeded.token}/bundle/${boot.currentVersion}.json`, { redirect: "manual" });
    expect(stale.status).toBe(302);
    expect(stale.headers.get("cache-control")).toBe("no-store");
    const followed = await get(stale.headers.get("location") ?? "");
    expect(followed.status).toBe(200);
    expect(await followed.text()).toContain("# V2");
    expect(stale.headers.get("location")).toBe(`/p/${seeded.token}/bundle/${v2}.json`);
  });

  it("never loops between versions after a publish and a restore, through a shared cache", async () => {
    // A shared cache that keeps every answer it may (s-maxage, no no-store) for the whole test.
    const kept = new Map<string, { status: number; headers: Headers; body: string }>();
    const edge = async (path: string) => {
      const hit = kept.get(path);
      if (hit) return hit;
      const response = await get(path, { redirect: "manual" });
      const entry = { status: response.status, headers: response.headers, body: await response.text() };
      const control = response.headers.get("cache-control") ?? "";
      if (/s-maxage=[1-9]/.test(control) && !control.includes("no-store")) kept.set(path, entry);
      return entry;
    };
    const open = async (path: string) => {
      const hops: string[] = [path];
      let entry = await edge(path);
      while (entry.status === 302 && hops.length <= 5) {
        hops.push(entry.headers.get("location") ?? "");
        entry = await edge(hops.at(-1) ?? "");
      }
      return { ...entry, hops };
    };
    const seeded = await seedArtifact();
    const v1 = seeded.version;
    // The V1 shell is cached; nobody fetched its bundle.
    await edge(`/p/${seeded.token}`);
    const v2 = await seedVersion(seeded, { current: true, markdown: "# V2" });
    const toV2 = await open(`/p/${seeded.token}/bundle/${v1}.json`);
    expect(toV2.status).toBe(200);
    expect(toV2.body).toContain("# V2");
    // Restore V1 before anyone asked for V2's bundle again.
    await env.DB.prepare("UPDATE artifacts SET current_version = ?1 WHERE id = ?2").bind(v1, seeded.artifactId).run();
    // In the reported case V2's bundle is cold at the edge: only the redirect to it is kept.
    kept.delete(`/p/${seeded.token}/bundle/${v2}.json`);
    const back = await open(`/p/${seeded.token}/bundle/${v2}.json`);
    expect(back.status).toBe(200);
    expect(back.body).toBe(seeded.bundle);
    expect(back.hops).toHaveLength(2);
  });

  it("serves only listed, committed images, sandboxed", async () => {
    const seeded = await seedArtifact();
    const listed = await seedAsset(seeded, { mime: "image/svg+xml" });
    const unlisted = await seedAsset(seeded, { listed: false });
    const pending = await seedAsset(seeded, { status: "pending" });
    const svg = await get(`/p/${seeded.token}/assets/${listed}`);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
    expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svg.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect((await get(`/p/${seeded.token}/assets/${unlisted}`)).status).toBe(404);
    expect((await get(`/p/${seeded.token}/assets/${pending}`)).status).toBe(404);
  });

  it("serves only the current version's images, never an unpublished draft's or a dropped one", async () => {
    const seeded = await seedArtifact();
    const v1Image = await seedAsset(seeded);
    const v2Image = await seedAsset(seeded, { inBundle: false });
    // V2 lists a disjoint image and is recorded, but V1 stays current.
    const v2 = await seedVersion(seeded, { images: [v2Image] });
    expect((await get(`/p/${seeded.token}/assets/${v1Image}`)).status).toBe(200);
    expect((await get(`/p/${seeded.token}/assets/${v2Image}`)).status).toBe(404);
    // Publishing V2 drops V1's image from the public page, though V1 still lists it.
    await env.DB.prepare("UPDATE artifacts SET current_version = ?1 WHERE id = ?2").bind(v2, seeded.artifactId).run();
    expect((await get(`/p/${seeded.token}/assets/${v2Image}`)).status).toBe(200);
    expect((await get(`/p/${seeded.token}/assets/${v1Image}`)).status).toBe(404);
  });

  it("answers one uniform 404 for every link that does not open", async () => {
    const off = await seedArtifact({ link: false });
    const takenDown = await seedArtifact();
    await env.DB.prepare("UPDATE artifacts SET takedown_at = '2026-12-12T00:00:00.000Z', takedown_by = ?2 WHERE id = ?1").bind(takenDown.artifactId, takenDown.personId).run();
    const unpublished = await seedArtifact();
    await env.DB.prepare("UPDATE artifacts SET current_version = NULL WHERE id = ?1").bind(unpublished.artifactId).run();
    const deleted = await seedArtifact();
    await env.DB.prepare("UPDATE artifacts SET deleted_at = '2026-12-12T00:00:00.000Z' WHERE id = ?1").bind(deleted.artifactId).run();
    const policyOff = await seedArtifact({ org: true, policy: { artifacts: "on", artifact_audiences: ["people"] } });
    const artifactsOff = await seedArtifact({ org: true, policy: { artifacts: "off", artifact_audiences: ["people", "public_link"] } });
    const allowed = await seedArtifact({ org: true, policy: { artifacts: "on", artifact_audiences: ["people", "public_link"] } });

    const answers = await Promise.all(
      [`/p/${off.token}`, `/p/${takenDown.token}`, `/p/${unpublished.token}`, `/p/${deleted.token}`, `/p/${policyOff.token}`, `/p/${artifactsOff.token}`, "/p/pub_short", `/p/pub_${"x".repeat(43)}`].map(async (path) => {
        const response = await get(path);
        return [response.status, response.headers.get("cache-control"), await response.text()];
      }),
    );
    for (const answer of answers) expect(answer).toEqual([404, "public, max-age=0, s-maxage=5", "Not found"]);
    const ok = await get(`/p/${allowed.token}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-tag")).toContain(`org:${allowed.orgId}`);
  });

  it("reaches no Durable Object: the page, its bundle and its pointer answer without one (A15)", async () => {
    const seeded = await seedArtifact();
    const touched: string[] = [];
    const refuse = (name: string) => new Proxy({}, { get: (_, key) => { touched.push(`${name}.${String(key)}`); throw new Error(`${name} was touched`); } });
    const target = { ...(env as unknown as PagesEnv), PAGE_ROOM: refuse("PAGE_ROOM"), PURGE_QUEUE: refuse("PURGE_QUEUE"), SANDBOX_ORIGIN: "https://sb.example" } as unknown as PagesEnv;
    for (const parts of [[seeded.token], [seeded.token, "bundle", `${seeded.version}.json`], [seeded.token, "pointer"]]) {
      const url = new URL(`https://pages.test/p/${parts.join("/")}`);
      const response = await publicRoute(new Request(url), target, url, parts);
      expect(response.status, url.pathname).toBe(200);
      await response.arrayBuffer();
    }
    expect(touched).toEqual([]);
  });

  it("refuses anything but GET and HEAD", async () => {
    const seeded = await seedArtifact();
    expect((await get(`/p/${seeded.token}`, { method: "POST" })).status).toBe(405);
    const head = await get(`/p/${seeded.token}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("answers health", async () => {
    expect(await (await get("/health")).text()).toBe("ok");
  });
});
