import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { addMembership, createTeam } from "../src/directory";
import { callJson, signIn, type SignedIn, type SigningKey } from "./helpers";

export const now = () => new Date().toISOString();

export interface Person extends SignedIn {
  sub: string;
}

export interface Org {
  id: string;
  ownerId: string;
  owner: Person;
  admin: Person;
  teamAdmin: Person;
  member: Person;
  teamA: string;
  teamB: string;
  parent: string;
  sub: string;
}

export async function manage(who: Person, orgId: string) {
  await env.DB.prepare("UPDATE persons SET managed_org_id = ?2 WHERE id = ?1").bind(who.sub, orgId).run();
}

export async function join(org: Org, who: Person, ownerId: string, role: "member" | "team_admin" = "member") {
  const actor = { personId: org.owner.sub, deviceId: org.owner.device };
  await addMembership(env.DB, { ownerId, personId: who.sub, role, source: "manual" }, actor, now());
}

export function orgFixture(key: () => SigningKey) {
  let unique = 0;
  const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

  async function person(prefix = "user"): Promise<Person> {
    const sub = next(prefix);
    return { ...(await signIn(key(), sub, `${next("device")}_mac`)), sub };
  }

  async function organization(): Promise<Org> {
    const owner = await person("owner");
    const created = await callJson<{ organization: { id: string }; owner: { id: string } }>("/v1/organizations", {
      method: "POST",
      token: owner.token,
      device: owner.device,
      body: { name: "Acme" },
    });
    expect(created.status).toBe(201);
    const id = created.body.organization.id;
    const ownerId = created.body.owner.id;
    const actor = { personId: owner.sub, deviceId: owner.device };
    const team = async (name: string, parentOwnerId = ownerId) => {
      const teamId = await createTeam(env.DB, { orgId: id, parentOwnerId, name }, actor, now());
      if (!teamId) throw new Error("no team");
      return teamId;
    };
    const teamA = await team("A");
    const teamB = await team("B");
    const parent = await team("Parent");
    const sub = await team("Sub", parent);
    const admin = await person("admin");
    const teamAdmin = await person("teamadmin");
    const member = await person("member");
    for (const [who, role] of [
      [admin, "org_admin"],
      [teamAdmin, "member"],
      [member, "member"],
    ] as const) {
      await addMembership(env.DB, { ownerId, personId: who.sub, role, source: "manual" }, actor, now());
    }
    await addMembership(env.DB, { ownerId: teamA, personId: teamAdmin.sub, role: "team_admin", source: "manual" }, actor, now());
    return { id, ownerId, owner, admin, teamAdmin, member, teamA, teamB, parent, sub };
  }

  return { next, person, organization };
}
