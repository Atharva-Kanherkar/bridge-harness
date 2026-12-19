import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/** The epic's directory contract, column for column. */
const CONTRACT: Record<string, string[]> = {
  organizations: [
    "id",
    "name",
    "workos_organization_id",
    "region",
    "policy",
    "created_at",
    "deleted_at",
    // 0002_artifacts.sql: one counter voids every viewer ticket in the org.
    "policy_epoch",
  ],
  organization_domains: ["org_id", "domain", "verified_at"],
  persons: ["id", "email", "name", "avatar_url", "managed_org_id", "created_at", "authz_epoch", "verified_email"],
  owners: [
    "id",
    "kind",
    "name",
    "org_id",
    "parent_owner_id",
    "directory_group_id",
    "created_at",
    "deleted_at",
  ],
  memberships: ["owner_id", "person_id", "role", "source", "created_at"],
  devices: ["id", "person_id", "name", "platform", "session_id", "last_seen_at", "revoked_at"],
  audit_events: [
    "id",
    "org_id",
    "actor_person_id",
    "actor_device_id",
    "action",
    "target_kind",
    "target_id",
    "detail",
    "at",
  ],
  // 0004_ingest_keys.sql: OpenTelemetry ingest keys (Team Dashboard 18).
  ingest_keys: [
    "id",
    "org_id",
    "label",
    "identity",
    "repo",
    "claude_billing",
    "secret_hash",
    "created_by",
    "created_at",
    "last_used_at",
    "revoked_at",
    "revoked_by",
    "accepted_events",
    "unmatched_events",
  ],
};

async function columns(table: string): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT name FROM pragma_table_info(?1)`)
    .bind(table)
    .all<{ name: string }>();
  return results.map((row) => row.name);
}

const NOW = "2026-11-29T00:00:00.000Z";

describe("directory migration", () => {
  it("creates every contract table with exactly its columns", async () => {
    for (const [table, expected] of Object.entries(CONTRACT)) {
      expect(await columns(table), table).toEqual(expected);
    }
  });

  it("keys memberships by owner and person", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM pragma_table_info('memberships') WHERE pk > 0 ORDER BY pk",
    ).all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual(["owner_id", "person_id"]);
  });

  it("keeps audit_events insert only", async () => {
    await env.DB.prepare(
      "INSERT INTO audit_events (id, action, at) VALUES ('aud_1', 'test.insert', ?1)",
    )
      .bind(NOW)
      .run();
    await expect(
      env.DB.prepare("UPDATE audit_events SET action = 'changed' WHERE id = 'aud_1'").run(),
    ).rejects.toThrow(/insert only/);
    await expect(env.DB.prepare("DELETE FROM audit_events WHERE id = 'aud_1'").run()).rejects.toThrow(
      /insert only/,
    );
    const row = await env.DB.prepare("SELECT action FROM audit_events WHERE id = 'aud_1'").first();
    expect(row).toEqual({ action: "test.insert" });
  });

  it("refuses a team or org owner without an organization", async () => {
    for (const kind of ["team", "org"]) {
      await expect(
        env.DB.prepare(
          "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, ?2, 'x', NULL, ?3)",
        )
          .bind(`own_bad_${kind}`, kind, NOW)
          .run(),
      ).rejects.toThrow(/CHECK/);
    }
  });

  it("refuses an unknown owner kind, role or membership source", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, created_at) VALUES ('own_bad_kind', 'group', 'x', ?1)",
      )
        .bind(NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO persons (id, created_at) VALUES ('user_check', ?1)").bind(NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, created_at) VALUES ('own_check', 'person', 'x', ?1)",
      ).bind(NOW),
    ]);
    await expect(
      env.DB.prepare(
        "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES ('own_check', 'user_check', 'superuser', 'manual', ?1)",
      )
        .bind(NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
    await expect(
      env.DB.prepare(
        "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES ('own_check', 'user_check', 'member', 'invite', ?1)",
      )
        .bind(NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("holds a nested team inside an organization with no schema change", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organizations (id, name, created_at) VALUES ('org_nested', 'Franchise', ?1)",
      ).bind(NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES ('own_org', 'org', 'Franchise', 'org_nested', ?1)",
      ).bind(NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, parent_owner_id, created_at) VALUES ('own_region', 'team', 'Region East', 'org_nested', 'own_org', ?1)",
      ).bind(NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, parent_owner_id, directory_group_id, created_at) VALUES ('own_store', 'team', 'Store 12', 'org_nested', 'own_region', 'dirgrp_12', ?1)",
      ).bind(NOW),
    ]);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM owners WHERE org_id = 'org_nested'").first(),
    ).toEqual({ n: 3 });
    // A second live org owner for the same organization is refused.
    await expect(
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES ('own_org_2', 'org', 'Dup', 'org_nested', ?1)",
      )
        .bind(NOW)
        .run(),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("refuses a policy that is not JSON", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO organizations (id, name, policy, created_at) VALUES ('org_bad', 'x', 'not json', ?1)",
      )
        .bind(NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });
});
