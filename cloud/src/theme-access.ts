// Who may see the list of themes of a team or an organization.

import { ownerAccess, type OwnerAccess } from "./directory";
import { HttpError, notFound } from "./http";
import { grantCounts, primary } from "./page-access";
import type { Context } from "./routes";
import { OWNER_ID } from "./validate";

/** The caller's access to a team's or organization's list; the same 404 as a list that is not there. */
export async function listAccess(ctx: Context, listId: string): Promise<OwnerAccess> {
  const access = OWNER_ID.test(listId) ? await ownerAccess(primary(ctx.env), ctx.caller.personId, listId) : null;
  if (!access || access.owner.kind === "person") throw notFound();
  if (!grantCounts(access.policy, access.owner.kind, true)) throw new HttpError(403, "disabled_by_policy", "Your organization has turned this list off.");
  return access;
}
