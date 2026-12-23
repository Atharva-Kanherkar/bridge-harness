// The lists of themes in Bridge Cloud, as the screens name them. The value of
// the public one is empty; a team's or an organization's is its owner id.
import type { CloudOwner, ThemeListing, ThemeListingState } from "../protocol/generated/protocol";

export const PUBLIC_LIST = "";

export interface ThemeList {
  id: string;
  name: string;
  /** The person's own themes are up at once. */
  admin: boolean;
}

const ADMINS = new Set(["org_owner", "org_admin", "team_admin"]);

/** The public list, then the person's organizations and teams. */
export function listsOf(owners: readonly CloudOwner[]): ThemeList[] {
  const groups = owners.filter(owner => owner.kind !== "person");
  // An organization's admin decides for its teams too.
  const runs = new Set(groups.filter(owner => owner.kind === "org" && ADMINS.has(owner.role)).map(owner => owner.orgId));
  const own = groups.map(owner => ({ id: owner.id, name: owner.name, admin: ADMINS.has(owner.role) || (!!owner.orgId && runs.has(owner.orgId)) }));
  return [{ id: PUBLIC_LIST, name: "Everyone in Bridge", admin: true }, ...own];
}

const STATES: Record<ThemeListingState, string> = {
  listed: "On the list",
  waiting: "Waits for an admin",
  rejected: "Not accepted",
  withdrawn: "Taken off",
  removed: "Removed",
  hidden_by_organization: "Hidden, because your organization does not allow public links",
};

export function stateText({ state, waiting, reason, added }: ThemeListing): string {
  const people = peopleText(added);
  const more = state === "listed" && waiting ? "The new version waits for an admin" : state === "withdrawn" ? null : reason;
  return [STATES[state], more, state === "listed" ? people[0].toUpperCase() + people.slice(1) : null].filter(Boolean).join(". ");
}

const count = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
export const peopleText = (added: number): string => (added === 0 ? "nobody added it yet" : added === 1 ? "1 person added it" : `${count.format(added)} people added it`);

/** The person's listing that publishing `name` to `list` would bring up to date. */
export const listingFor = (listings: readonly ThemeListing[], list: string, name: string): ThemeListing | undefined =>
  listings.find(each => (each.listId ?? PUBLIC_LIST) === list && each.name === name && (each.state === "listed" || each.state === "waiting" || each.state === "rejected"));
