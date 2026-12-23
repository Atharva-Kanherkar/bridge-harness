import { describe, expect, it } from "vitest";
import type { CloudOwner, ThemeListing } from "../protocol/generated/protocol";
import { listingFor, listsOf, PUBLIC_LIST, stateText } from "./lists";

const owner = (id: string, kind: string, role: string, orgId?: string): CloudOwner => ({ id, kind, name: id, role, ...(orgId ? { orgId } : {}) } as CloudOwner);
const listing = (more: Partial<ThemeListing> = {}): ThemeListing => ({ listingId: "a", name: "Night", state: "listed", waiting: false, added: 1, ...more });

describe("lists of themes", () => {
  it("an organization's admin decides for its teams, a team's admin for the team, a member for none", () => {
    const admins = (owners: CloudOwner[]) => listsOf(owners).slice(1).filter(list => list.admin).map(list => list.id);
    const teams = [owner("me", "person", "member"), owner("a", "team", "member", "o"), owner("b", "team", "team_admin", "o"), owner("c", "team", "member", "p")];
    expect(admins([owner("org", "org", "org_admin", "o"), ...teams])).toEqual(["org", "a", "b"]);
    expect(admins([owner("org", "org", "member", "o"), ...teams])).toEqual(["b"]);
    expect(listsOf([]).map(list => list.id)).toEqual([PUBLIC_LIST]);
    expect(listsOf(teams).map(list => list.id)).toEqual([PUBLIC_LIST, "a", "b", "c"]);
  });

  it("says what became of a theme, and why", () => {
    expect(stateText(listing())).toBe("On the list. 1 person added it");
    expect(stateText(listing({ waiting: true, added: 2 }))).toBe("On the list. The new version waits for an admin. 2 people added it");
    expect(stateText(listing({ state: "rejected", reason: "Too bright" }))).toBe("Not accepted. Too bright");
    expect(stateText(listing({ state: "removed", reason: "Stolen" }))).toBe("Removed. Stolen");
    expect(stateText(listing({ state: "withdrawn", reason: "x" }))).toBe("Taken off");
  });

  it("brings up to date the listing with the same name on the same list, never one that is gone", () => {
    const all = [listing({ listingId: "gone", state: "removed" }), listing({ listingId: "team", listId: "t" }), listing({ listingId: "public" })];
    expect(listingFor(all, PUBLIC_LIST, "Night")?.listingId).toBe("public");
    expect(listingFor(all, "t", "Night")?.listingId).toBe("team");
    expect(listingFor(all, PUBLIC_LIST, "Day")).toBeUndefined();
    expect(listingFor(all.slice(0, 1), PUBLIC_LIST, "Night")).toBeUndefined();
  });
});
