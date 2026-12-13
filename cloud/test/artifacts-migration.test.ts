import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * `0002_artifacts.sql`, the artifacts contract (docs/artifacts.md): the
 * columns A0 locks, the constraints every later slice relies on, and the
 * upgrade from a database that only had `0001_directory.sql`.
 */

const NOW = "2026-12-10T00:00:00.000Z";
const LATER = "2026-12-24T00:00:00.000Z";

const CONTRACT: Record<string, string[]> = {
  cloud_pages: ["page_id", "owner_id", "org_id", "created_by", "created_at", "deleted_at"],
  artifacts: [
    "id",
    "page_id",
    "owner_id",
    "org_id",
    "published_title",
    "published_summary",
    "current_version",
    "current_version_room_seq",
    "pinned_version",
    "og_image_hash",
    "share_latest",
    "allow_viewer_history",
    "allow_viewer_shared_storage",
    "public_link_role",
    "public_token_hash",
    "public_token_ciphertext",
    "public_token_created_at",
    "grant_epoch",
    "takedown_at",
    "takedown_by",
    "takedown_reason",
    "last_published_at",
    "created_by",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  artifact_grants: ["artifact_id", "principal_kind", "principal_id", "role", "granted_by", "granted_at"],
  artifact_email_invites: [
    "id",
    "artifact_id",
    "email_lower",
    "role",
    "token_hash",
    "invited_by",
    "expires_at",
    "accepted_by",
    "accepted_at",
    "revoked_at",
    "created_at",
  ],
  artifact_access_requests: [
    "id",
    "artifact_id",
    "requester_person_id",
    "requested_role",
    "note",
    "status",
    "decided_by",
    "decided_at",
    "created_at",
  ],
  owner_assets: ["owner_id", "sha256", "mime", "size_bytes", "status", "uploaded_by", "expires_at", "created_at"],
  artifact_assets: ["artifact_id", "sha256", "owner_id", "ref_count"],
  owner_quotas: [
    "owner_id",
    "max_artifacts",
    "max_total_bytes",
    "max_versions_per_artifact",
    "max_asset_bytes",
    "updated_at",
  ],
  owner_usage: ["owner_id", "artifact_count", "asset_bytes", "bundle_bytes", "snapshot_bytes", "updated_at"],
  r2_gc_queue: [
    "id",
    "r2_key",
    "owner_id",
    "kind",
    "size_bytes",
    "not_before_at",
    "attempts",
    "last_error",
    "created_at",
  ],
  artifact_reports: [
    "id",
    "artifact_id",
    "org_id",
    "reason",
    "detail",
    "reporter_ip_hash",
    "status",
    "resolved_by",
    "resolved_at",
    "created_at",
  ],
};

async function columns(table: string): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT name FROM pragma_table_info(?1)`)
    .bind(table)
    .all<{ name: string }>();
  return results.map((row) => row.name);
}

const run = (sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values).run();

/** One organization, its org owner, one person in it, and one synced page. */
beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO organizations (id, name, created_at) VALUES ('org_a', 'Acme', ?1)").bind(NOW),
    env.DB.prepare("INSERT INTO persons (id, created_at) VALUES ('per_a', ?1)").bind(NOW),
    env.DB.prepare("INSERT INTO persons (id, created_at) VALUES ('per_b', ?1)").bind(NOW),
    env.DB.prepare(
      "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES ('own_org', 'org', 'Acme', 'org_a', ?1)",
    ).bind(NOW),
    env.DB.prepare(
      "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES ('own_team', 'team', 'Eng', 'org_a', ?1)",
    ).bind(NOW),
    env.DB.prepare(
      "INSERT INTO cloud_pages (page_id, owner_id, org_id, created_by, created_at) VALUES ('page_1', 'own_team', 'org_a', 'per_a', ?1)",
    ).bind(NOW),
    env.DB.prepare(
      "INSERT INTO cloud_pages (page_id, owner_id, org_id, created_by, created_at) VALUES ('page_2', 'own_team', 'org_a', 'per_a', ?1)",
    ).bind(NOW),
  ]);
});

let artifacts = 0;
async function newArtifact(pageId: string, extra: Record<string, unknown> = {}): Promise<string> {
  artifacts += 1;
  const id = `art_${artifacts.toString().padStart(24, "0")}`;
  const fields = { id, page_id: pageId, owner_id: "own_team", org_id: "org_a", created_by: "per_a", created_at: NOW, updated_at: NOW, ...extra };
  const names = Object.keys(fields);
  await run(
    `INSERT INTO artifacts (${names.join(", ")}) VALUES (${names.map((_, index) => `?${index + 1}`).join(", ")})`,
    ...Object.values(fields),
  );
  return id;
}

describe("artifacts migration", () => {
  it("creates every contract table with exactly its columns", async () => {
    for (const [table, expected] of Object.entries(CONTRACT)) {
      expect(await columns(table), table).toEqual(expected);
    }
  });

  it("starts every organization and person at epoch 1", async () => {
    expect(await env.DB.prepare("SELECT policy_epoch FROM organizations WHERE id = 'org_a'").first()).toEqual({
      policy_epoch: 1,
    });
    expect(await env.DB.prepare("SELECT authz_epoch FROM persons WHERE id = 'per_a'").first()).toEqual({
      authz_epoch: 1,
    });
  });

  it("keeps the public link role, hash and ciphertext set or cleared together", async () => {
    await expect(newArtifact("page_1", { public_link_role: "viewer" })).rejects.toThrow(/CHECK/);
    await expect(newArtifact("page_1", { public_token_hash: "h" })).rejects.toThrow(/CHECK/);
    await expect(
      newArtifact("page_1", { public_link_role: "viewer", public_token_hash: "h", public_token_ciphertext: null }),
    ).rejects.toThrow(/CHECK/);
    await expect(
      newArtifact("page_1", { public_link_role: "editor", public_token_hash: "h", public_token_ciphertext: "c" }),
    ).rejects.toThrow(/CHECK/);
    const id = await newArtifact("page_1", {
      public_link_role: "viewer",
      public_token_hash: "hash_1",
      public_token_ciphertext: "ciphertext_1",
    });
    // Turning the link off clears all three at once; clearing one alone is refused.
    await expect(run("UPDATE artifacts SET public_token_hash = NULL WHERE id = ?1", id)).rejects.toThrow(/CHECK/);
    await run(
      "UPDATE artifacts SET public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL WHERE id = ?1",
      id,
    );
    await run("UPDATE artifacts SET deleted_at = ?1 WHERE id = ?2", NOW, id);
  });

  it("allows one live artifact per page, and a new one after a soft delete", async () => {
    const first = await newArtifact("page_2");
    await expect(newArtifact("page_2")).rejects.toThrow(/UNIQUE/);
    await run("UPDATE artifacts SET deleted_at = ?1 WHERE id = ?2", NOW, first);
    await expect(newArtifact("page_2")).resolves.toMatch(/^art_/);
  });

  it("keeps a public token hash unique among live artifacts", async () => {
    await run(
      "INSERT INTO cloud_pages (page_id, owner_id, created_by, created_at) VALUES ('page_3', 'own_team', 'per_a', ?1), ('page_4', 'own_team', 'per_a', ?1)",
      NOW,
    );
    const link = { public_link_role: "viewer", public_token_hash: "same", public_token_ciphertext: "c" };
    await newArtifact("page_3", link);
    await expect(newArtifact("page_4", link)).rejects.toThrow(/UNIQUE/);
  });

  it("refuses an unknown principal kind or grant role, and an owner grant", async () => {
    const id = await newArtifact("page_1");
    const grant = (kind: string, role: string) =>
      run(
        "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, ?2, 'x', ?3, 'per_a', ?4)",
        id,
        kind,
        role,
        NOW,
      );
    await expect(grant("group", "viewer")).rejects.toThrow(/CHECK/);
    await expect(grant("team", "owner")).rejects.toThrow(/CHECK/);
    await grant("team", "editor");
    await grant("organization", "viewer");
    await expect(grant("team", "viewer")).rejects.toThrow(/UNIQUE|PRIMARY/);
    await run("UPDATE artifacts SET deleted_at = ?1 WHERE id = ?2", NOW, id);
  });

  it("keeps one open invite per address and one pending request per person", async () => {
    const id = await newArtifact("page_1");
    const invite = (inviteId: string, tokenHash: string) =>
      run(
        "INSERT INTO artifact_email_invites (id, artifact_id, email_lower, role, token_hash, invited_by, expires_at, created_at) VALUES (?1, ?2, 'client@example.com', 'viewer', ?3, 'per_a', ?4, ?5)",
        inviteId,
        id,
        tokenHash,
        LATER,
        NOW,
      );
    await invite("ainv_1", "t1");
    await expect(invite("ainv_2", "t2")).rejects.toThrow(/UNIQUE/);
    await run("UPDATE artifact_email_invites SET revoked_at = ?1 WHERE id = 'ainv_1'", NOW);
    await invite("ainv_3", "t3");

    const request = (requestId: string) =>
      run(
        "INSERT INTO artifact_access_requests (id, artifact_id, requester_person_id, requested_role, status, created_at) VALUES (?1, ?2, 'per_b', 'commenter', 'pending', ?3)",
        requestId,
        id,
        NOW,
      );
    await request("areq_1");
    await expect(request("areq_2")).rejects.toThrow(/UNIQUE/);
    await run("UPDATE artifact_access_requests SET status = 'denied' WHERE id = 'areq_1'");
    await request("areq_3");
    await run("UPDATE artifacts SET deleted_at = ?1 WHERE id = ?2", NOW, id);
  });

  it("refuses negative usage and non-positive asset sizes", async () => {
    await expect(
      run("INSERT INTO owner_usage (owner_id, artifact_count, updated_at) VALUES ('own_team', -1, ?1)", NOW),
    ).rejects.toThrow(/CHECK/);
    await run("INSERT INTO owner_usage (owner_id, artifact_count, updated_at) VALUES ('own_team', 1, ?1)", NOW);
    // A conditional decrement can never drive a counter below zero.
    await expect(run("UPDATE owner_usage SET artifact_count = artifact_count - 2 WHERE owner_id = 'own_team'")).rejects.toThrow(
      /CHECK/,
    );
    await expect(
      run(
        "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, created_at) VALUES ('own_team', ?1, 'image/png', 0, 'pending', 'per_a', ?2)",
        "a".repeat(64),
        NOW,
      ),
    ).rejects.toThrow(/CHECK/);
  });

  it("removes an artifact's grants, invites, requests, assets and reports with it", async () => {
    await run(
      "INSERT INTO cloud_pages (page_id, owner_id, created_by, created_at) VALUES ('page_cascade', 'own_team', 'per_a', ?1)",
      NOW,
    );
    const id = await newArtifact("page_cascade");
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, 'person', 'per_b', 'viewer', 'per_a', ?2)",
      ).bind(id, NOW),
      env.DB.prepare(
        "INSERT INTO artifact_email_invites (id, artifact_id, email_lower, role, token_hash, invited_by, expires_at, created_at) VALUES ('ainv_c', ?1, 'x@example.com', 'viewer', 'tc', 'per_a', ?2, ?3)",
      ).bind(id, LATER, NOW),
      env.DB.prepare(
        "INSERT INTO artifact_access_requests (id, artifact_id, requester_person_id, requested_role, status, created_at) VALUES ('areq_c', ?1, 'per_b', 'viewer', 'pending', ?2)",
      ).bind(id, NOW),
      env.DB.prepare("INSERT INTO artifact_assets (artifact_id, sha256, owner_id) VALUES (?1, ?2, 'own_team')").bind(
        id,
        "b".repeat(64),
      ),
      env.DB.prepare(
        "INSERT INTO artifact_reports (id, artifact_id, org_id, reason, reporter_ip_hash, status, created_at) VALUES ('arep_c', ?1, 'org_a', 'phishing', 'iphash', 'open', ?2)",
      ).bind(id, NOW),
    ]);
    await run("DELETE FROM artifacts WHERE id = ?1", id);
    for (const table of [
      "artifact_grants",
      "artifact_email_invites",
      "artifact_access_requests",
      "artifact_assets",
      "artifact_reports",
    ]) {
      const row = await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE artifact_id = ?1`).bind(id).first();
      expect(row, table).toEqual({ n: 0 });
    }
  });

  it("refuses an artifact on a page no owner registered", async () => {
    await expect(newArtifact("page_nobody_registered")).rejects.toThrow(/FOREIGN KEY/);
  });

  it("upgrades a database that only had 0001 without touching its rows", async () => {
    const [directory, artifactsMigration] = env.TEST_MIGRATIONS;
    expect(directory?.name).toBe("0001_directory.sql");
    expect(artifactsMigration?.name).toBe("0002_artifacts.sql");
    // A scratch SQLite: a Durable Object of another class, by a name no test uses.
    const scratch = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName("migration-upgrade-scratch"));
    const after = await runInDurableObject(scratch, (_instance, state) => {
      const sql = state.storage.sql;
      for (const query of directory?.queries ?? []) sql.exec(query);
      sql.exec("INSERT INTO organizations (id, name, created_at) VALUES ('org_old', 'Before', ?)", NOW);
      sql.exec("INSERT INTO persons (id, email, created_at) VALUES ('per_old', 'old@example.com', ?)", NOW);
      for (const query of artifactsMigration?.queries ?? []) sql.exec(query);
      return {
        org: sql.exec("SELECT id, name, policy_epoch FROM organizations").toArray(),
        person: sql.exec("SELECT id, email, authz_epoch FROM persons").toArray(),
        artifacts: sql.exec("SELECT count(*) AS n FROM artifacts").one(),
      };
    });
    expect(after.org).toEqual([{ id: "org_old", name: "Before", policy_epoch: 1 }]);
    expect(after.person).toEqual([{ id: "per_old", email: "old@example.com", authz_epoch: 1 }]);
    expect(after.artifacts).toEqual({ n: 0 });
  });

  it("adds the verified address and rate-limit indexes to a database at 0002 without touching its rows", async () => {
    const [directory, artifactsMigration, inviteLinks] = env.TEST_MIGRATIONS;
    expect(inviteLinks?.name).toBe("0003_artifact_sharing.sql");
    const scratch = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName("migration-0003-scratch"));
    const after = await runInDurableObject(scratch, (_instance, state) => {
      const sql = state.storage.sql;
      for (const query of [...(directory?.queries ?? []), ...(artifactsMigration?.queries ?? [])]) sql.exec(query);
      sql.exec("INSERT INTO persons (id, email, created_at) VALUES ('per_old', 'old@example.com', ?)", NOW);
      sql.exec("INSERT INTO owners (id, kind, name, created_at) VALUES ('own_old', 'person', 'Old', ?)", NOW);
      sql.exec(
        "INSERT INTO cloud_pages (page_id, owner_id, created_by, created_at) VALUES ('page_old', 'own_old', 'per_old', ?)",
        NOW,
      );
      sql.exec(
        "INSERT INTO artifacts (id, page_id, owner_id, created_by, created_at, updated_at) VALUES ('art_old', 'page_old', 'own_old', 'per_old', ?1, ?1)",
        NOW,
      );
      sql.exec(
        `INSERT INTO artifact_email_invites (id, artifact_id, email_lower, role, token_hash, invited_by, expires_at, created_at)
         VALUES ('ainv_old', 'art_old', 'old@example.com', 'viewer', 'hash_old', 'per_old', ?1, ?2)`,
        LATER,
        NOW,
      );
      for (const query of inviteLinks?.queries ?? []) sql.exec(query);
      return {
        invites: sql.exec("SELECT id, token_hash FROM artifact_email_invites").toArray(),
        person: sql.exec("SELECT id, email, verified_email FROM persons").toArray(),
        indexes: sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('artifact_email_invites_inviter', 'artifact_access_requests_requester') ORDER BY name")
          .toArray(),
      };
    });
    expect(after.invites).toEqual([{ id: "ainv_old", token_hash: "hash_old" }]);
    // A self-declared address never becomes a verified one.
    expect(after.person).toEqual([{ id: "per_old", email: "old@example.com", verified_email: null }]);
    expect(after.indexes).toEqual([{ name: "artifact_access_requests_requester" }, { name: "artifact_email_invites_inviter" }]);
  });
});
