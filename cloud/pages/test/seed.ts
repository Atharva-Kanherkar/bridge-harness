import { env } from "cloudflare:workers";
import { tokenHash } from "../../src/artifact-tokens";

/** Minimal rows for a published artifact, written straight to D1 and R2. */
let next = 0;
const id = (prefix: string, length = 24) => `${prefix}${String(++next).padStart(length, "0")}`;
const now = "2026-12-12T00:00:00.000Z";

export interface Seeded {
  artifactId: string;
  ownerId: string;
  personId: string;
  orgId: string | null;
  token: string;
  version: string;
  bundle: string;
}

export const hex = (n: number) => n.toString(16).padStart(64, "0");

export async function seedArtifact(options: { org?: boolean; policy?: Record<string, unknown>; title?: string; summary?: string; link?: boolean } = {}): Promise<Seeded> {
  const personId = id("user_", 26);
  const orgId = options.org ? id("org_", 32) : null;
  const ownerId = id("own_", 24);
  const pageId = crypto.randomUUID();
  const artifactId = id("art_");
  const token = `pub_${id("", 43)}`;
  const version = hex(++next);
  const bundle = JSON.stringify({ schema: 1, title: options.title ?? "Plan", markdown: "# Plan\n\nhello", features: [], databases: [], apps: [], images: [] });
  const statements = [
    env.DB.prepare("INSERT INTO persons (id, email, name, created_at) VALUES (?1, ?2, 'Ada', ?3)").bind(personId, `${personId}@example.org`, now),
  ];
  if (orgId) {
    statements.push(env.DB.prepare("INSERT INTO organizations (id, name, policy, created_at) VALUES (?1, 'Acme', ?2, ?3)").bind(orgId, JSON.stringify(options.policy ?? {}), now));
  }
  const link = options.link ?? true;
  const hash = link ? await tokenHash(token) : null;
  statements.push(
    env.DB.prepare("INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'person', 'Ada', ?2, ?3)").bind(ownerId, orgId, now),
    env.DB.prepare("INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'manual', ?3)").bind(ownerId, personId, now),
    env.DB.prepare("INSERT INTO cloud_pages (page_id, owner_id, org_id, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(pageId, ownerId, orgId, personId, now),
    env.DB.prepare(
      `INSERT INTO artifacts (id, page_id, owner_id, org_id, published_title, published_summary, current_version, public_link_role, public_token_hash,
         public_token_ciphertext, created_by, created_at, updated_at, last_published_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ?12)`,
    ).bind(artifactId, pageId, ownerId, orgId, options.title ?? "Plan", options.summary ?? "What ships", version, link ? "viewer" : null, hash, link ? "v1:x:y:z" : null, personId, now),
  );
  await env.DB.batch(statements);
  await env.PAGES_BUCKET.put(`artifacts/${artifactId}/versions/${version}.json`, bundle);
  return { artifactId, ownerId, personId, orgId, token, version, bundle };
}

/** Add an image to the owner's store and, unless `listed` is false, to the artifact. */
export async function seedAsset(seeded: Seeded, options: { mime?: string; listed?: boolean; status?: "committed" | "pending" } = {}): Promise<string> {
  const sha = hex(++next);
  await env.DB.prepare(
    "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, created_at) VALUES (?1, ?2, ?3, 5, ?4, ?5, ?6)",
  )
    .bind(seeded.ownerId, sha, options.mime ?? "image/png", options.status ?? "committed", seeded.personId, now)
    .run();
  if (options.listed ?? true) {
    await env.DB.prepare("INSERT INTO artifact_assets (artifact_id, sha256, owner_id) VALUES (?1, ?2, ?3)").bind(seeded.artifactId, sha, seeded.ownerId).run();
  }
  await env.PAGES_BUCKET.put(`owners/${seeded.ownerId}/assets/${sha}`, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  return sha;
}
