/**
 * A1: images for synced pages. Presigned uploads sign the exact type, length
 * and `If-None-Match: *`; `:commit` checks size, magic bytes, hash and SVG
 * content before an image counts; dedupe never crosses owners.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/bytes";
import { assetKey, hostileSvg, magicMatches } from "../src/assets-presign";
import { call, callJson, count, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("assets-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
});

afterEach(() => vi.restoreAllMocks());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2, 3]);

async function pageFor(who: SignedIn): Promise<string> {
  const pageId = newPageId();
  const pushed = await pushPage(who, pageId, who.ownerId, [await wireUpdate(new Page().type("with an image"))]);
  expect(pushed.status).toBe(200);
  return pageId;
}

async function presign(who: SignedIn, pageId: string, body: Record<string, unknown>) {
  return callJson<{ status: string; url?: string; headers?: Record<string, string>; error?: string }>(
    `/v1/pages/${pageId}/assets:presign`,
    { method: "POST", token: who.token, device: who.device, body },
  );
}

async function commit(who: SignedIn, pageId: string, sha256: string) {
  return callJson<{ status?: string; error?: string }>(`/v1/pages/${pageId}/assets:commit`, {
    method: "POST",
    token: who.token,
    device: who.device,
    body: { sha256 },
  });
}

/** Presign, then put the bytes where the presigned PUT would have. */
async function upload(who: SignedIn, pageId: string, bytes: Uint8Array, mime: string, declaredSize = bytes.byteLength) {
  const sha256 = await sha256Hex(bytes);
  const signed = await presign(who, pageId, { sha256, mime, size_bytes: declaredSize });
  expect(signed.status).toBe(200);
  if (signed.body.status === "upload") await env.PAGES_BUCKET.put(assetKey(who.ownerId, sha256), bytes);
  return { sha256, signed };
}

describe("presign", () => {
  it("signs the exact type, length and If-None-Match for a five-minute PUT", async () => {
    const alice = await fixture.person("alice");
    const pageId = await pageFor(alice);
    const sha256 = await sha256Hex(PNG);
    const signed = await presign(alice, pageId, { sha256, mime: "image/png", size_bytes: PNG.byteLength });
    expect(signed.body.status).toBe("upload");
    const url = new URL(signed.body.url ?? "");
    expect(url.host).toBe("0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/bridge-pages-dev/owners/${alice.ownerId}/assets/${sha256}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host;if-none-match");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(signed.body.headers).toEqual({
      "content-type": "image/png",
      "content-length": String(PNG.byteLength),
      "if-none-match": "*",
    });
    expect(await count("owner_assets", "owner_id = ? AND status = 'pending'", alice.ownerId)).toBe(1);
  });

  it("refuses types outside the allowlist and sizes past the cap", async () => {
    const alice = await fixture.person("alice");
    const pageId = await pageFor(alice);
    const sha256 = await sha256Hex(PNG);
    expect((await presign(alice, pageId, { sha256, mime: "text/html", size_bytes: 10 })).status).toBe(415);
    expect((await presign(alice, pageId, { sha256, mime: "image/png", size_bytes: 21 * 1024 * 1024 })).status).toBe(413);
    expect((await presign(alice, pageId, { sha256, mime: "image/svg+xml", size_bytes: 3 * 1024 * 1024 })).status).toBe(413);
  });

  it("answers 503 assets_unavailable when the R2 token is not configured", async () => {
    const alice = await fixture.person("alice");
    const pageId = await pageFor(alice);
    const saved = env.R2_SECRET_ACCESS_KEY;
    try {
      (env as { R2_SECRET_ACCESS_KEY?: string }).R2_SECRET_ACCESS_KEY = undefined;
      const refused = await presign(alice, pageId, { sha256: await sha256Hex(PNG), mime: "image/png", size_bytes: PNG.byteLength });
      expect(refused.status).toBe(503);
      expect(refused.body.error).toBe("assets_unavailable");
    } finally {
      (env as { R2_SECRET_ACCESS_KEY?: string }).R2_SECRET_ACCESS_KEY = saved;
    }
  });
});

describe("commit", () => {
  it("counts a checked upload once, then dedupes it within the owner only", async () => {
    const alice = await fixture.person("alice");
    const bob = await fixture.person("bob");
    const pageId = await pageFor(alice);
    const { sha256 } = await upload(alice, pageId, PNG, "image/png");
    expect((await commit(alice, pageId, sha256)).body.status).toBe("committed");
    expect(await count("owner_usage", "owner_id = ? AND asset_bytes = ?", alice.ownerId, PNG.byteLength)).toBe(1);
    expect((await presign(alice, await pageFor(alice), { sha256, mime: "image/png", size_bytes: PNG.byteLength })).body.status).toBe(
      "exists",
    );
    // Bob holding the same bytes does not learn Alice has them.
    expect((await presign(bob, await pageFor(bob), { sha256, mime: "image/png", size_bytes: PNG.byteLength })).body.status).toBe(
      "upload",
    );
  });

  it("refuses wrong magic bytes, a wrong size and a hostile SVG, deleting the object", async () => {
    const alice = await fixture.person("alice");
    const pageId = await pageFor(alice);
    const notPng = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const onload = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
    for (const [bytes, mime, declared, code] of [
      [notPng, "image/png", notPng.byteLength, "asset_type_mismatch"],
      [PNG, "image/png", PNG.byteLength + 5, "asset_size_mismatch"],
      [svg, "image/svg+xml", svg.byteLength, "asset_svg_refused"],
      [onload, "image/svg+xml", onload.byteLength, "asset_svg_refused"],
    ] as const) {
      const { sha256 } = await upload(alice, pageId, bytes, mime, declared);
      const refused = await commit(alice, pageId, sha256);
      expect(refused.status, code).toBe(422);
      expect(refused.body.error).toBe(code);
      expect(await env.PAGES_BUCKET.head(assetKey(alice.ownerId, sha256))).toBeNull();
      expect(await count("owner_assets", "owner_id = ? AND sha256 = ?", alice.ownerId, sha256)).toBe(0);
    }
  });

  it("serves a committed image with nosniff and a sandboxing CSP, and hides it from others", async () => {
    const alice = await fixture.person("alice");
    const bob = await fixture.person("bob");
    const pageId = await pageFor(alice);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
    const { sha256 } = await upload(alice, pageId, svg, "image/svg+xml");
    expect((await commit(alice, pageId, sha256)).status).toBe(200);
    const served = await call(`/v1/pages/${pageId}/assets/${sha256}`, { token: alice.token, device: alice.device });
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/svg+xml");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(served.headers.get("x-bridge-sha256")).toBe(sha256);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(svg);
    expect((await call(`/v1/pages/${pageId}/assets/${sha256}`, { token: bob.token, device: bob.device })).status).toBe(404);
    // The short name a page's Markdown uses finds it too, with the full hash in a header.
    const short = await call(`/v1/pages/${pageId}/assets/${sha256.slice(0, 16)}`, { token: alice.token, device: alice.device });
    expect(short.status).toBe(200);
    expect(short.headers.get("x-bridge-sha256")).toBe(sha256);
    expect(new Uint8Array(await short.arrayBuffer())).toEqual(svg);
    for (const other of [sha256.slice(0, 15), sha256.slice(0, 17), sha256.slice(0, 16).toUpperCase()]) {
      expect((await call(`/v1/pages/${pageId}/assets/${other}`, { token: alice.token, device: alice.device })).status).toBe(404);
    }
  });
  it("blocks a viewer from reading owner images outside the granted artifact and counts concurrent commits once", async () => {
    const alice = await fixture.person("alice");
    const bob = await fixture.person("bob");
    const privatePage = await pageFor(alice);
    const sharedPage = await pageFor(alice);
    const secret = new Uint8Array([...PNG, 1, 2, 3]);
    const secretUp = await upload(alice, privatePage, secret, "image/png");
    expect((await commit(alice, privatePage, secretUp.sha256)).status).toBe(200);
    const sharedUp = await upload(alice, sharedPage, PNG, "image/png");
    const [first, second] = await Promise.all([commit(alice, sharedPage, sharedUp.sha256), commit(alice, sharedPage, sharedUp.sha256)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await count("owner_usage", "owner_id = ? AND asset_bytes = ?", alice.ownerId, secret.byteLength + PNG.byteLength)).toBe(1);
    const created = await callJson<{ artifact: { id: string } }>(`/v1/pages/${sharedPage}/artifact`, {
      method: "POST",
      token: alice.token,
      device: alice.device,
      body: {},
    });
    expect(created.status).toBe(201);
    await env.DB.prepare(
      `INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at)
       VALUES (?, 'person', (SELECT person_id FROM memberships WHERE owner_id = ? LIMIT 1), 'viewer',
               (SELECT person_id FROM memberships WHERE owner_id = ? LIMIT 1), '2026-12-11T00:00:00.000Z')`,
    )
      .bind(created.body.artifact.id, bob.ownerId, alice.ownerId)
      .run();
    // Without an artifact_assets row, Bob cannot fetch Alice's private page image.
    expect((await call(`/v1/pages/${sharedPage}/assets/${secretUp.sha256}`, { token: bob.token, device: bob.device })).status).toBe(404);
    await env.DB.prepare("INSERT INTO artifact_assets (artifact_id, sha256, owner_id, ref_count) VALUES (?, ?, ?, 1)")
      .bind(created.body.artifact.id, sharedUp.sha256, alice.ownerId)
      .run();
    expect((await call(`/v1/pages/${sharedPage}/assets/${sharedUp.sha256}`, { token: bob.token, device: bob.device })).status).toBe(200);
  });
});

describe("content checks", () => {
  it("knows each allowed type's signature", () => {
    expect(magicMatches("image/png", PNG)).toBe(true);
    expect(magicMatches("image/jpeg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(magicMatches("image/gif", new TextEncoder().encode("GIF89a"))).toBe(true);
    expect(magicMatches("image/webp", new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe(true);
    expect(magicMatches("image/png", new TextEncoder().encode("GIF89a"))).toBe(false);
    expect(hostileSvg('<svg><a href="javascript:alert(1)"/></svg>')).toBe(true);
    expect(hostileSvg('<svg><a href="&#106;avascript:alert(1)"/></svg>')).toBe(true);
    expect(hostileSvg('<svg/onload=alert(1)></svg>')).toBe(true);
    expect(hostileSvg('<?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg/>')).toBe(true);
    expect(hostileSvg("<svg><foreignObject/></svg>")).toBe(true);
    expect(hostileSvg('<svg><rect width="1"/></svg>')).toBe(false);
  });
});
