import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_ID,
  base62,
  CONTENT_HASH,
  INVITE_ID,
  newArtifactId,
  newArtifactScopedId,
  newPublicToken,
  PAGE_ID,
  PUBLIC_TOKEN,
  UPDATE_ID,
} from "../src/artifact-ids";
import { AUDIT_ACTIONS } from "../src/audit";
import { SCHEMA as OWNER_CATALOG_SCHEMA } from "../src/owner-catalog";
import { SCHEMA as PAGE_ROOM_SCHEMA } from "../src/page-room";

/** SHA-256, hex. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("PageRoom schema", () => {
  // Pinned when A0 locked it. Additive only: a new value here means a table
  // or column was added on purpose, and the docs say so.
  const PAGE_ROOM_SCHEMA_SHA256 = "37eaa9fa26800802b2eb63cefabb2cd7d30d668c442c1bae4ad2bdfb23af3f0f";
  // A0's statements, unchanged: A2 only appended `version_images`, and A6
  // only `issued_tokens`.
  const PAGE_ROOM_A0_SHA256 = "2239eb9c724b21687a09da29fa1b47342ee02866414f5560b12c5b4df99c0c40";
  const PAGE_ROOM_A2_SHA256 = "8b442a7a1077a8ebd44830b02639de8ac16bd465eb9b9bc3cf88d4cb0c48c03e";

  it("is pinned, and only appends to what A0 locked", async () => {
    expect(await sha256(PAGE_ROOM_SCHEMA.join("\n"))).toBe(PAGE_ROOM_SCHEMA_SHA256);
    expect(await sha256(PAGE_ROOM_SCHEMA.slice(0, -1).join("\n"))).toBe(PAGE_ROOM_A2_SHA256);
    expect(await sha256(PAGE_ROOM_SCHEMA.slice(0, -2).join("\n"))).toBe(PAGE_ROOM_A0_SHA256);
  });

  it("makes the contract tables and refuses rows outside it", async () => {
    const scratch = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName("schema-scratch-page-room"));
    const outcome = await runInDurableObject(scratch, (_instance, state) => {
      const sql = state.storage.sql;
      for (const statement of PAGE_ROOM_SCHEMA) sql.exec(statement);
      for (const statement of PAGE_ROOM_SCHEMA) sql.exec(statement);
      const columns = (table: string) =>
        sql
          .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", table)
          .toArray()
          .map((row) => row.name);
      const refused = (statement: string, ...values: unknown[]) => {
        try {
          sql.exec(statement, ...values);
          return false;
        } catch {
          return true;
        }
      };
      const at = "2026-12-10T00:00:00.000Z";
      return {
        updates: columns("updates"),
        comments: columns("comments"),
        storage: columns("storage"),
        badStatus: refused(
          "INSERT INTO agent_dispatches (id, thread_id, comment_id, requested_by_person_id, status, created_at, updated_at) VALUES ('dsp_1', 'thr_1', 'cmt_1', 'per_1', 'sleeping', ?, ?)",
          at,
          at,
        ),
        sharedWithOwner: refused(
          "INSERT INTO storage (block_id, scope, scope_owner_id, key, value, byte_len, updated_by, updated_at) VALUES ('b', 'shared', 'per_1', 'k', 'v', 1, 'per_1', ?)",
          at,
        ),
        personalWithoutOwner: refused(
          "INSERT INTO storage (block_id, scope, scope_owner_id, key, value, byte_len, updated_by, updated_at) VALUES ('b', 'personal', '', 'k', 'v', 1, 'per_1', ?)",
          at,
        ),
        sharedOk: !refused(
          "INSERT INTO storage (block_id, scope, scope_owner_id, key, value, byte_len, updated_by, updated_at) VALUES ('b', 'shared', '', 'k', 'v', 1, 'per_1', ?)",
          at,
        ),
        duplicateUpdate:
          !refused(
            "INSERT INTO updates (seq, update_id, bytes, hlc, person_id, actor, device_id, at) VALUES (1, ?, x'00', 'h', 'per_1', 'person', 'dev', ?)",
            "0".repeat(32),
            at,
          ) &&
          refused(
            "INSERT INTO updates (seq, update_id, bytes, hlc, person_id, actor, device_id, at) VALUES (2, ?, x'00', 'h', 'per_1', 'person', 'dev', ?)",
            "0".repeat(32),
            at,
          ),
      };
    });
    expect(outcome.updates).toEqual(["seq", "update_id", "bytes", "hlc", "person_id", "actor", "device_id", "at"]);
    expect(outcome.comments).toContain("anchor_quote_json");
    expect(outcome.storage).toEqual([
      "block_id",
      "scope",
      "scope_owner_id",
      "key",
      "value",
      "rev",
      "byte_len",
      "updated_by",
      "updated_at",
    ]);
    expect(outcome.badStatus, "an unknown dispatch status").toBe(true);
    expect(outcome.sharedWithOwner, "shared storage names no owner").toBe(true);
    expect(outcome.personalWithoutOwner, "personal storage names its person").toBe(true);
    expect(outcome.sharedOk).toBe(true);
    expect(outcome.duplicateUpdate, "a Yjs update is stored once").toBe(true);
  });
});

describe("OwnerCatalog schema", () => {
  const OWNER_CATALOG_SCHEMA_SHA256 = "018f51fd8df1ad95a294ef720b43a420a358c04625cc9e6539c83e62c88fe17b";

  it("is pinned", async () => {
    expect(await sha256(OWNER_CATALOG_SCHEMA.join("\n"))).toBe(OWNER_CATALOG_SCHEMA_SHA256);
  });

  it("gives every head change its own feed sequence", async () => {
    const scratch = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName("schema-scratch-owner-catalog"));
    const outcome = await runInDurableObject(scratch, (_instance, state) => {
      const sql = state.storage.sql;
      for (const statement of OWNER_CATALOG_SCHEMA) sql.exec(statement);
      const columns = sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('page_heads')")
        .toArray()
        .map((row) => row.name);
      const head = "INSERT INTO page_heads (page_id, head_seq, head_hlc, head_at, feed_seq) VALUES (?, 1, 'h', 'at', ?)";
      sql.exec(head, "p1", 1);
      let duplicateFeedSeq = false;
      try {
        sql.exec(head, "p2", 1);
      } catch {
        duplicateFeedSeq = true;
      }
      return { columns, duplicateFeedSeq };
    });
    expect(outcome.columns).toEqual([
      "page_id",
      "head_seq",
      "head_hlc",
      "head_at",
      "pending_dispatches",
      "feed_seq",
      "deleted_at",
    ]);
    expect(outcome.duplicateFeedSeq).toBe(true);
  });
});

describe("artifact ids", () => {
  it("makes prefixed CSPRNG ids in the documented shapes", () => {
    const seen = new Set<string>();
    for (let index = 0; index < 2000; index += 1) {
      const artifact = newArtifactId();
      expect(artifact).toMatch(ARTIFACT_ID);
      seen.add(artifact);
      expect(newPublicToken()).toMatch(PUBLIC_TOKEN);
    }
    expect(seen.size).toBe(2000);
    expect(newArtifactScopedId("ainv")).toMatch(INVITE_ID);
  });

  it("draws every base62 character", () => {
    const characters = new Set(base62(20_000));
    expect(characters.size).toBe(62);
  });

  it("checks hashes and page ids strictly", () => {
    expect("a".repeat(64)).toMatch(CONTENT_HASH);
    expect("A".repeat(64)).not.toMatch(CONTENT_HASH);
    expect("a".repeat(16)).not.toMatch(CONTENT_HASH);
    expect("0".repeat(32)).toMatch(UPDATE_ID);
    expect("01938a3c-0000-7000-8000-000000000001").toMatch(PAGE_ID);
    expect("01938a3c-0000-4000-8000-000000000001").not.toMatch(PAGE_ID);
    expect("art_short").not.toMatch(ARTIFACT_ID);
    expect(`pub_${"A".repeat(42)}`).not.toMatch(PUBLIC_TOKEN);
  });
});

describe("artifact audit actions", () => {
  it("lists the 24 actions the contract names, A3 adding the access request pair", () => {
    expect(AUDIT_ACTIONS.filter((action) => action.startsWith("artifact."))).toEqual([
      "artifact.create",
      "artifact.publish",
      "artifact.version_restore",
      "artifact.version_delete",
      "artifact.share",
      "artifact.unshare",
      "artifact.role_change",
      "artifact.invite_create",
      "artifact.invite_accept",
      "artifact.invite_revoke",
      "artifact.link_create",
      "artifact.link_reset",
      "artifact.link_disable",
      "artifact.unpublish",
      "artifact.takedown",
      "artifact.takedown_clear",
      "artifact.transfer",
      "artifact.delete",
      "artifact.expire",
      "artifact.token_mint",
      "artifact.token_revoke",
      "artifact.report",
      "artifact.access_request",
      "artifact.access_deny",
    ]);
  });
});
