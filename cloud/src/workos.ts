import type { Env } from "./env";
import { HttpError } from "./http";
import { workosApiBase } from "./workos-base";

/**
 * Server-only calls to the WorkOS API using the Worker secret `WORKOS_API_KEY`.
 * The secret never leaves the Worker, never reaches a response, and never
 * reaches a log. Error bodies from WorkOS are discarded so upstream details
 * cannot leak through our API.
 */

const FETCH_TIMEOUT_MS = 5_000;

export interface WorkosOrganization {
  id: string;
  name: string;
}

export interface WorkosInvitation {
  id: string;
  email: string;
  state: string;
  accept_invitation_url: string | null;
}

export interface WorkosOrgMembership {
  id: string;
  user_id: string;
  organization_id: string;
  status: string;
}

/** The bindings WorkOS calls need; `bridge-pages` passes its own. */
export type WorkosEnv = Pick<Env, "WORKOS_API_KEY" | "WORKOS_API_BASE">;

export function workosConfigured(env: WorkosEnv): boolean {
  return typeof env.WORKOS_API_KEY === "string" && env.WORKOS_API_KEY.trim().length > 0;
}

function apiKey(env: WorkosEnv): string {
  const key = env.WORKOS_API_KEY?.trim();
  if (!key) throw new HttpError(503, "workos_unavailable");
  return key;
}

async function workosRequest(
  env: Env,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${apiKey(env)}`,
    accept: "application/json",
  };
  let payload: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let response: Response;
  try {
    response = await fetch(`${workosApiBase(env)}${path}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(502, "workos_error");
  }
  if (!response.ok) {
    throw new HttpError(502, "workos_error");
  }
  return response;
}

export async function createWorkosOrganization(env: Env, name: string): Promise<WorkosOrganization> {
  const response = await workosRequest(env, "POST", "/organizations", { name });
  const data = (await response.json()) as { id?: unknown; name?: unknown };
  if (typeof data.id !== "string" || data.id.length === 0) {
    throw new HttpError(502, "workos_error");
  }
  return { id: data.id, name: typeof data.name === "string" ? data.name : name };
}

export async function createWorkosOrgMembership(
  env: Env,
  input: { userId: string; organizationId: string },
): Promise<void> {
  await workosRequest(env, "POST", "/user_management/organization_memberships", {
    user_id: input.userId,
    organization_id: input.organizationId,
  });
}

export async function sendWorkosInvitation(
  env: Env,
  input: { email: string; organizationId: string; inviterUserId: string },
): Promise<WorkosInvitation> {
  const response = await workosRequest(env, "POST", "/user_management/invitations", {
    email: input.email,
    organization_id: input.organizationId,
    inviter_user_id: input.inviterUserId,
  });
  const data = (await response.json()) as {
    id?: unknown;
    email?: unknown;
    state?: unknown;
    accept_invitation_url?: unknown;
  };
  if (typeof data.id !== "string" || data.id.length === 0) {
    throw new HttpError(502, "workos_error");
  }
  return {
    id: data.id,
    email: typeof data.email === "string" ? data.email : input.email,
    state: typeof data.state === "string" ? data.state : "pending",
    accept_invitation_url:
      typeof data.accept_invitation_url === "string" ? data.accept_invitation_url : null,
  };
}

/** Rename the WorkOS organization, whose name its invitation emails carry. */
export async function renameWorkosOrganization(env: Env, organizationId: string, name: string): Promise<void> {
  await workosRequest(env, "PUT", `/organizations/${encodeURIComponent(organizationId)}`, { name });
}

/** An invitation as WorkOS holds it: `pending`, `accepted`, `expired` or `revoked`, and who accepted it. */
export interface WorkosInvitationRead {
  state: string;
  accepted_user_id: string | null;
}

/** The invitation, or null when WorkOS answers for another id or another organization. */
export async function readWorkosInvitation(
  env: Env,
  invitationId: string,
  organizationId: string,
): Promise<WorkosInvitationRead | null> {
  const response = await workosRequest(env, "GET", `/user_management/invitations/${encodeURIComponent(invitationId)}`);
  const data = (await response.json()) as Record<string, unknown>;
  if (data.id !== invitationId || data.organization_id !== organizationId || typeof data.state !== "string") return null;
  return { state: data.state, accepted_user_id: typeof data.accepted_user_id === "string" ? data.accepted_user_id : null };
}

/** Where an invitation stands in WorkOS: `pending`, `accepted`, `expired` or `revoked`. */
export async function workosInvitationState(
  env: Env,
  invitationId: string,
  organizationId: string,
): Promise<string | null> {
  return (await readWorkosInvitation(env, invitationId, organizationId))?.state ?? null;
}

export async function revokeWorkosInvitation(env: Env, invitationId: string): Promise<void> {
  await workosRequest(env, "POST", `/user_management/invitations/${encodeURIComponent(invitationId)}/revoke`);
}

/** Send a pending invitation's email again. WorkOS refuses one that is not pending. */
export async function resendWorkosInvitation(env: Env, invitationId: string): Promise<void> {
  await workosRequest(env, "POST", `/user_management/invitations/${encodeURIComponent(invitationId)}/resend`);
}

export async function listWorkosOrgMemberships(
  env: Env,
  userId: string,
  organizationId: string,
): Promise<WorkosOrgMembership[]> {
  const query = new URLSearchParams({
    user_id: userId,
    organization_id: organizationId,
  });
  const response = await workosRequest(
    env,
    "GET",
    `/user_management/organization_memberships?${query.toString()}`,
  );
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) return [];
  const out: WorkosOrgMembership[] = [];
  for (const item of body.data) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (
      typeof row.id === "string" &&
      typeof row.user_id === "string" &&
      typeof row.organization_id === "string" &&
      typeof row.status === "string"
    ) {
      out.push({
        id: row.id,
        user_id: row.user_id,
        organization_id: row.organization_id,
        status: row.status,
      });
    }
  }
  return out;
}

export async function deleteWorkosOrgMembership(env: Env, membershipId: string): Promise<void> {
  await workosRequest(
    env,
    "DELETE",
    `/user_management/organization_memberships/${encodeURIComponent(membershipId)}`,
  );
}

/**
 * One AuthKit user's email and whether WorkOS verified it; null when there is
 * no such user. Invites trust this, never `persons.email`.
 */
/**
 * A user's email and whether WorkOS verified it. Null when WorkOS has no such
 * user; any other failure throws 502, so a caller can tell "no" from "could
 * not ask".
 */
export async function getWorkosUser(
  env: WorkosEnv,
  userId: string,
): Promise<{ email: string; email_verified: boolean } | null> {
  let response: Response;
  try {
    response = await fetch(`${workosApiBase(env)}/user_management/users/${encodeURIComponent(userId)}`, {
      headers: { authorization: `Bearer ${apiKey(env)}`, accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(502, "workos_error");
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new HttpError(502, "workos_error");
  const body = (await response.json()) as Record<string, unknown>;
  if (typeof body.email !== "string") return null;
  return { email: body.email, email_verified: body.email_verified === true };
}

/**
 * The one WorkOS user who owns this address and verified it, or null: none,
 * more than one, unverified, or WorkOS not configured. Sharing by email uses
 * this, never `persons.email`, which a device declares for itself.
 */
export async function findVerifiedWorkosUser(env: Env, email: string): Promise<{ id: string; email: string } | null> {
  if (!workosConfigured(env)) return null;
  const query = new URLSearchParams({ email });
  const response = await workosRequest(env, "GET", `/user_management/users?${query.toString()}`);
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) return null;
  const matches = body.data.filter((item): item is Record<string, unknown> => {
    const row = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
    return typeof row?.id === "string" && typeof row.email === "string" && row.email.toLowerCase() === email.toLowerCase();
  });
  if (matches.length !== 1 || matches[0]?.email_verified !== true) return null;
  return { id: matches[0].id as string, email: (matches[0].email as string).toLowerCase() };
}

/** AuthKit user ids with this email. WorkOS keeps an email to one user per environment. */
export async function listWorkosUserIdsByEmail(env: Env, email: string): Promise<string[]> {
  const query = new URLSearchParams({ email });
  const response = await workosRequest(env, "GET", `/user_management/users?${query.toString()}`);
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) return [];
  const ids: string[] = [];
  for (const item of body.data) {
    const row = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
    const rowEmail = typeof row?.email === "string" ? row.email.toLowerCase() : null;
    if (row && typeof row.id === "string" && row.id.length > 0 && rowEmail === email.toLowerCase()) {
      ids.push(row.id);
    }
  }
  return ids;
}

/**
 * A one-time Admin Portal link for the organization's IT team. WorkOS lets
 * it live five minutes; it is handed to the admin who asked and never stored
 * or logged.
 */
export async function generateWorkosPortalLink(
  env: Env,
  organizationId: string,
  intent: "sso" | "dsync" | "domain_verification",
): Promise<string> {
  const response = await workosRequest(env, "POST", "/portal/generate_link", {
    organization: organizationId,
    intent,
  });
  const data = (await response.json()) as { link?: unknown };
  if (typeof data.link !== "string" || !data.link.startsWith("https://")) {
    throw new HttpError(502, "workos_error");
  }
  return data.link;
}

/** A connection or directory, as the admin console shows it: no ids. */
export interface WorkosSetupStatus {
  type: string;
  state: string;
  name: string;
}

async function setupList(env: Env, path: string, typeKey: "connection_type" | "type"): Promise<WorkosSetupStatus[]> {
  const response = await workosRequest(env, "GET", path);
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) throw new HttpError(502, "workos_error");
  return body.data.map((item: Record<string, unknown>) => {
    const type = item[typeKey];
    if (typeof type !== "string" || typeof item.state !== "string") throw new HttpError(502, "workos_error");
    return { type, state: item.state, name: typeof item.name === "string" ? item.name : "" };
  });
}

/** The organization's SSO connections and their state. */
export function listWorkosConnections(env: Env, organizationId: string): Promise<WorkosSetupStatus[]> {
  return setupList(env, `/connections?organization_id=${encodeURIComponent(organizationId)}&limit=100`, "connection_type");
}

/** The organization's directories and their state. */
export function listWorkosDirectories(env: Env, organizationId: string): Promise<WorkosSetupStatus[]> {
  return setupList(env, `/directories?organization_id=${encodeURIComponent(organizationId)}&limit=100`, "type");
}
