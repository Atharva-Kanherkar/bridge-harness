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

/**
 * Add an image to the owner's store and, unless `listed` is false, to the
 * artifact and its current version's bundle (`inBundle: false` leaves the
 * bundle alone, as for an image only another version lists).
 */
export async function seedAsset(seeded: Seeded, options: { mime?: string; listed?: boolean; inBundle?: boolean; status?: "committed" | "pending" } = {}): Promise<string> {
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
  if ((options.listed ?? true) && (options.inBundle ?? true)) {
    const key = `artifacts/${seeded.artifactId}/versions/${seeded.version}.json`;
    const bundle = JSON.parse((await (await env.PAGES_BUCKET.get(key))?.text()) ?? seeded.bundle) as { images?: { sha256: string }[] };
    bundle.images = [...(bundle.images ?? []), { sha256: sha }];
    seeded.bundle = JSON.stringify(bundle);
    await env.PAGES_BUCKET.put(key, seeded.bundle);
  }
  return sha;
}

/**
 * Record another version listing these images (already in the owner's store),
 * as a publish does. It becomes current only with `current: true`; otherwise
 * it stays recorded but unpublished.
 */
export async function seedVersion(seeded: Seeded, options: { images?: string[]; current?: boolean; markdown?: string } = {}): Promise<string> {
  const version = hex(++next);
  const images = options.images ?? [];
  await env.PAGES_BUCKET.put(
    `artifacts/${seeded.artifactId}/versions/${version}.json`,
    JSON.stringify({ schema: 1, title: "Plan", markdown: options.markdown ?? `# ${version.slice(-4)}`, features: [], databases: [], apps: [], images: images.map((sha256) => ({ sha256 })) }),
  );
  const statements = images.map((sha) =>
    env.DB.prepare(
      `INSERT INTO artifact_assets (artifact_id, sha256, owner_id, ref_count) VALUES (?1, ?2, ?3, 1)
       ON CONFLICT (artifact_id, sha256) DO UPDATE SET ref_count = ref_count + 1`,
    ).bind(seeded.artifactId, sha, seeded.ownerId),
  );
  if (options.current) statements.push(env.DB.prepare("UPDATE artifacts SET current_version = ?1 WHERE id = ?2").bind(version, seeded.artifactId));
  if (statements.length > 0) await env.DB.batch(statements);
  return version;
}

/** A person with no space of their own yet, as a first web sign-in finds them. */
export async function seedPerson(email?: string): Promise<string> {
  const personId = id("user_", 26);
  await env.DB.prepare("INSERT INTO persons (id, email, name, created_at) VALUES (?1, ?2, 'Cy', ?3)").bind(personId, email ?? `${personId}@example.org`, now).run();
  return personId;
}

export async function grant(artifactId: string, personId: string, role: "viewer" | "commenter" | "editor", grantedBy: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, 'person', ?2, ?3, ?4, ?5)",
  )
    .bind(artifactId, personId, role, grantedBy, now)
    .run();
}

/** Make the person a member of the organization's own owner, creating it on first use. */
export async function joinOrg(orgId: string, personId: string): Promise<void> {
  const ownerId = `own_${orgId.slice(-20).padStart(24, "0")}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'org', 'Acme', ?2, ?3) ON CONFLICT (id) DO NOTHING").bind(ownerId, orgId, now),
    env.DB.prepare("INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'manual', ?3)").bind(ownerId, personId, now),
  ]);
}

/** A second published version, kept as history. */
export async function seedOldVersion(seeded: Seeded): Promise<string> {
  const version = hex(++next);
  await env.PAGES_BUCKET.put(`artifacts/${seeded.artifactId}/versions/${version}.json`, JSON.stringify({ schema: 1, title: "Old", markdown: "old" }));
  return version;
}
