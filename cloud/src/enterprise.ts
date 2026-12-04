import type { Env } from "./env";
import type { WorkosEvent } from "./webhooks";

/**
 * What a WorkOS event does to the directory, worked out before anything is
 * written. `webhooks.ts` writes `statements` in one D1 batch together with the
 * event's audit row, then runs the wipes.
 */
export interface EventPlan {
  /** The Bridge organization the event is about. */
  orgId: string;
  statements: D1PreparedStatement[];
  /** Extra fields for the event's audit row. Ids only, never an email or name. */
  detail: Record<string, unknown>;
  /** Owners whose records go once the batch is written (managed offboarding). */
  wipeOwnerIds?: string[];
  /** People whose paired phones go with their data. */
  wipePersonIds?: string[];
}

const WORKOS_ORG = /^org_[A-Za-z0-9_]{1,100}$/;
const DOMAIN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface BridgeOrg {
  id: string;
  orgOwnerId: string;
}

/** The live Bridge organization linked to a WorkOS organization id. */
export async function orgForWorkos(db: D1Database, workosOrgId: unknown): Promise<BridgeOrg | null> {
  if (typeof workosOrgId !== "string" || !WORKOS_ORG.test(workosOrgId)) return null;
  const row = await db
    .prepare(
      `SELECT org.id, oo.id AS org_owner_id
       FROM organizations org
       JOIN owners oo ON oo.org_id = org.id AND oo.kind = 'org' AND oo.deleted_at IS NULL
       WHERE org.workos_organization_id = ?1 AND org.deleted_at IS NULL`,
    )
    .bind(workosOrgId)
    .first<{ id: string; org_owner_id: string }>();
  return row ? { id: row.id, orgOwnerId: row.org_owner_id } : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// ---------------------------------------------------------------- domains

/**
 * `organization_domain.*`: the only writer of `organization_domains`. A
 * domain counts as verified only while WorkOS says `verified`, and one that
 * another organization already verified is never taken.
 */
async function planDomain(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  const domain =
    event.event === "organization_domain.verification_failed"
      ? object(event.data.organization_domain)
      : event.data;
  if (!domain) return "ignored";
  const org = await orgForWorkos(env.DB, domain.organization_id);
  const name = typeof domain.domain === "string" ? domain.domain.trim().toLowerCase() : "";
  if (!org || !DOMAIN.test(name)) return "ignored";

  if (event.event === "organization_domain.deleted") {
    return {
      orgId: org.id,
      statements: [
        env.DB.prepare("DELETE FROM organization_domains WHERE org_id = ?1 AND domain = ?2").bind(org.id, name),
      ],
      detail: { domain: name, state: "deleted" },
    };
  }
  const verified = domain.state === "verified" && event.event !== "organization_domain.verification_failed";
  return {
    orgId: org.id,
    statements: [
      env.DB.prepare(
        `INSERT INTO organization_domains (org_id, domain, verified_at)
         SELECT ?1, ?2, ?3
         WHERE ?3 IS NULL OR NOT EXISTS (
           SELECT 1 FROM organization_domains
           WHERE domain = ?2 AND org_id <> ?1 AND verified_at IS NOT NULL)
         ON CONFLICT (org_id, domain) DO UPDATE SET verified_at = excluded.verified_at`,
      ).bind(org.id, name, verified ? now : null),
    ],
    detail: { domain: name, state: verified ? "verified" : "unverified" },
  };
}

// ---------------------------------------------------------------- dispatch

const DOMAIN_EVENTS = new Set([
  "organization_domain.created",
  "organization_domain.updated",
  "organization_domain.verified",
  "organization_domain.verification_failed",
  "organization_domain.deleted",
]);

/** The plan for one verified event, or `ignored` for one Bridge does not act on. */
export async function planEvent(env: Env, event: WorkosEvent, now: string): Promise<EventPlan | "ignored"> {
  if (DOMAIN_EVENTS.has(event.event)) return planDomain(env, event, now);
  return "ignored";
}
