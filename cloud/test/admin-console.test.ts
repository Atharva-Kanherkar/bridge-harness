/**
 * Slice O4: the admin console's hosting. The Worker serves the console's files
 * on its own origin with strict headers, never serves the API there or the
 * console on the API's origin, and lets the console's origin, and no other,
 * call the authenticated API from a browser.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyCaller } from "../src/auth";
import { addMembership, createTeam } from "../src/directory";
import { workosApiBase } from "../src/workos-base";
import {
  call,
  callJson,
  CLIENT_ID,
  FakeWorkOS,
  makeKey,
  mintToken,
  signIn,
  type SignedIn,
  type SigningKey,
} from "./helpers";
import { WorkosDirectoryFake } from "./workos-fake";

const CONSOLE = "https://admin.test";
const API = "https://cloud.test";

let key: SigningKey;
let directory: WorkosDirectoryFake;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

function fetchAt(url: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(url, init));
}

function preflightFrom(origin: string, path = "/v1/me", method = "GET") {
  return fetchAt(`${API}${path}`, {
    method: "OPTIONS",
    headers: { origin, "access-control-request-method": method, "access-control-request-headers": "authorization" },
  });
}

beforeAll(async () => {
  key = await makeKey("kid-admin-console");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish(CLIENT_ID, key);
  workos.install();
  directory = new WorkosDirectoryFake();
  directory.install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("console hostname", () => {
  it("serves the app on every page path with strict headers and its config", async () => {
    for (const path of ["/", "/teams", "/org_123/audit"]) {
      const response = await fetchAt(`${CONSOLE}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toBe(
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
          `connect-src ${API} https://api.workos.com; base-uri 'none'; form-action 'none'; ` +
          "frame-ancestors 'none'; manifest-src 'self'",
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(response.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
      expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      const html = await response.text();
      const content = /<meta name="bridge-console" content="([^"]*)"/.exec(html)?.[1] ?? "";
      expect(JSON.parse(content.replaceAll("&quot;", '"'))).toEqual({
        api: API,
        client_id: CLIENT_ID,
        workos: "https://api.workos.com",
      });
    }
  });

  it("never answers a page with 304, so a changed var reaches the next load", async () => {
    const assets = env.ASSETS;
    if (!assets) throw new Error("the console's assets are not bound");
    const file = await assets.fetch(new Request(`${CONSOLE}/index.html`));
    const etag = file.headers.get("etag");
    expect(etag).toBeTruthy();
    await file.arrayBuffer();
    for (const path of ["/", "/teams"]) {
      const response = await fetchAt(`${CONSOLE}${path}`, {
        headers: { "if-none-match": etag ?? "", "if-modified-since": "Fri, 01 Jan 2100 00:00:00 GMT" },
      });
      expect(response.status, path).toBe(200);
      expect(await response.text()).toContain('content="{&quot;api&quot;');
      expect(response.headers.get("etag")).toBeNull();
      expect(response.headers.get("last-modified")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("serves the console's own scripts with the same headers", async () => {
    const response = await fetchAt(`${CONSOLE}/assets/app.js`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("console");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("answers only GET and HEAD", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await fetchAt(`${CONSOLE}/`, { method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
      expect(response.headers.get("content-security-policy")).not.toBeNull();
    }
    expect((await fetchAt(`${CONSOLE}/`, { method: "HEAD" })).status).toBe(200);
  });

  it("never serves the API, so a token sent there reaches no handler", async () => {
    const someone = await signIn(key, next("user"), `${next("device")}_mac`);
    for (const path of ["/v1", "/v1/me", "/v1/organizations"]) {
      const response = await fetchAt(`${CONSOLE}${path}`, {
        headers: { authorization: `Bearer ${someone.token}`, "x-bridge-device": someone.device },
      });
      expect(response.status, path).toBe(404);
      expect(await response.text()).toBe("Not found");
    }
  });
});

describe("API hostname", () => {
  it("never serves a console file", async () => {
    for (const path of ["/", "/index.html", "/assets/app.js", "/teams"]) {
      const response = await fetchAt(`${API}${path}`);
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });
});

describe("CORS", () => {
  it("answers the console's preflight with the methods that path serves", async () => {
    const response = await preflightFrom(CONSOLE, "/v1/organizations/org_1/policy", "PATCH");
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(CONSOLE);
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, PATCH");
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "authorization, content-type, x-bridge-device, x-bridge-profile",
    );
    expect(response.headers.get("access-control-max-age")).toBe("600");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("gives any other origin no CORS header at all", async () => {
    for (const origin of ["https://evil.example", "https://admin.test.evil.example", "http://admin.test", "null"]) {
      const response = await preflightFrom(origin);
      expect(response.status, origin).toBe(405);
      expect(response.headers.get("access-control-allow-origin"), origin).toBeNull();
      const someone = await signIn(key, next("user"), `${next("device")}_mac`);
      const real = await fetchAt(`${API}/v1/me`, {
        headers: { origin, authorization: `Bearer ${someone.token}`, "x-bridge-device": someone.device },
      });
      expect(real.status).toBe(200);
      expect(real.headers.get("access-control-allow-origin"), origin).toBeNull();
    }
  });

  it("lets the console read answers and refusals alike", async () => {
    const someone = await signIn(key, next("user"), `${next("device")}_mac`);
    const ok = await fetchAt(`${API}/v1/me`, {
      headers: { origin: CONSOLE, authorization: `Bearer ${someone.token}`, "x-bridge-device": someone.device },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(CONSOLE);
    expect(ok.headers.get("access-control-expose-headers")).toBe("content-disposition");
    expect(ok.headers.get("vary")).toContain("Origin");
    const refused = await fetchAt(`${API}/v1/me`, { headers: { origin: CONSOLE } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe(CONSOLE);
  });

  it("never opens phone routes or the WorkOS webhook to a browser", async () => {
    for (const [path, method] of [
      ["/v1/companion/pair", "POST"],
      ["/v1/companion", "GET"],
      ["/v1/companion/tokens", "PUT"],
      ["/v1/webhooks/workos", "POST"],
    ] as const) {
      const pre = await preflightFrom(CONSOLE, path, method);
      expect(pre.status, path).toBe(405);
      expect(pre.headers.get("access-control-allow-origin"), path).toBeNull();
      const real = await fetchAt(`${API}${path}`, { method, headers: { origin: CONSOLE } });
      expect(real.headers.get("access-control-allow-origin"), path).toBeNull();
    }
  });
});

describe("WorkOS stand-in", () => {
  it("is honoured only on plain-http loopback", () => {
    expect(workosApiBase({})).toBe("https://api.workos.com");
    for (const base of ["http://127.0.0.1:8788", "http://localhost:9000", "http://[::1]:8788", "http://127.0.0.1:8788/"]) {
      expect(workosApiBase({ WORKOS_API_BASE: base }), base).toBe(new URL(base).origin);
    }
    for (const base of [
      "https://127.0.0.1:8788",
      "http://evil.example",
      "https://evil.example",
      "http://127.0.0.1.evil.example",
      "http://user:pw@127.0.0.1:8788",
      "http://127.0.0.1:8788/prefix",
      "not a url",
      "",
    ]) {
      expect(workosApiBase({ WORKOS_API_BASE: base }), base).toBe("https://api.workos.com");
    }
  });

  it("is where token keys come from when set", async () => {
    vi.restoreAllMocks();
    const seen: string[] = [];
    const stand = "http://127.0.0.1:8788";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push(url);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return Response.json({ issuer: `https://api.workos.com/user_management/${CLIENT_ID}` });
      }
      return Response.json({ keys: [key.publicJwk] });
    });
    const token = await mintToken({ key, sub: next("user"), sid: "session_standin" });
    expect(await verifyCaller(`Bearer ${token}`, new Set([CLIENT_ID]), Date.now(), stand)).not.toBeNull();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((url) => url.startsWith(`${stand}/`))).toBe(true);
  });
});

interface Person extends SignedIn {
  sub: string;
}

async function person(prefix = "user"): Promise<Person> {
  const sub = next(prefix);
  return { ...(await signIn(key, sub, `${next("device")}_mac`)), sub };
}

const stamp = () => new Date().toISOString();

interface Org {
  id: string;
  ownerId: string;
  workosId: string;
  owner: Person;
  admin: Person;
  teamAdmin: Person;
  member: Person;
  teamId: string;
}

/** An organization with an owner, an org admin, a team admin and a member. */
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
  const row = await env.DB.prepare("SELECT workos_organization_id AS w FROM organizations WHERE id = ?1")
    .bind(id)
    .first<{ w: string }>();
  const actor = { personId: owner.sub, deviceId: owner.device };
  const teamId = await createTeam(env.DB, { orgId: id, parentOwnerId: ownerId, name: "Platform" }, actor, stamp());
  if (!teamId || !row) throw new Error("no team");
  const admin = await person("admin");
  const teamAdmin = await person("teamadmin");
  const member = await person("member");
  for (const [who, role] of [
    [admin, "org_admin"],
    [teamAdmin, "member"],
    [member, "member"],
  ] as const) {
    await addMembership(env.DB, { ownerId, personId: who.sub, role, source: "manual" }, actor, stamp());
  }
  await addMembership(env.DB, { ownerId: teamId, personId: teamAdmin.sub, role: "team_admin", source: "manual" }, actor, stamp());
  return { id, ownerId, workosId: row.w, owner, admin, teamAdmin, member, teamId };
}

interface PeopleBody {
  people: {
    person_id: string;
    role: string;
    source: string;
    managed: boolean;
    directory_managed: boolean;
    teams: { owner_id: string; name: string; role: string; source: string; directory_managed: boolean }[];
  }[];
}

describe("people", () => {
  it("lists every member with their teams for the org owner and admins, and 404s anyone else", async () => {
    const org = await organization();
    const actor = { personId: org.owner.sub, deviceId: org.owner.device };
    const synced = await person("synced");
    await addMembership(env.DB, { ownerId: org.ownerId, personId: synced.sub, role: "member", source: "directory" }, actor, stamp());
    await addMembership(env.DB, { ownerId: org.teamId, personId: synced.sub, role: "member", source: "directory" }, actor, stamp());
    const managed = await person("managed");
    await addMembership(env.DB, { ownerId: org.ownerId, personId: managed.sub, role: "member", source: "manual" }, actor, stamp());
    await env.DB.prepare("UPDATE persons SET managed_org_id = ?2 WHERE id = ?1").bind(managed.sub, org.id).run();
    // A deleted team's memberships are not listed.
    const gone = await createTeam(env.DB, { orgId: org.id, parentOwnerId: org.ownerId, name: "Gone" }, actor, stamp());
    if (!gone) throw new Error("no team");
    await addMembership(env.DB, { ownerId: gone, personId: org.member.sub, role: "member", source: "manual" }, actor, stamp());
    const deleted = await call(`/v1/organizations/${org.id}/teams/${gone}?cascade=true`, {
      method: "DELETE",
      token: org.owner.token,
      device: org.owner.device,
    });
    expect(deleted.status).toBe(200);

    for (const who of [org.owner, org.admin]) {
      const listed = await callJson<PeopleBody>(`/v1/organizations/${org.id}/people`, { token: who.token, device: who.device });
      expect(listed.status).toBe(200);
      const by = new Map(listed.body.people.map((row) => [row.person_id, row]));
      // Joined within the same millisecond, ties order by person id.
      expect([...by.keys()].toSorted()).toEqual(
        [org.owner.sub, org.admin.sub, org.teamAdmin.sub, org.member.sub, synced.sub, managed.sub].toSorted(),
      );
      expect(by.get(org.owner.sub)).toMatchObject({ role: "org_owner", managed: false, directory_managed: false, teams: [] });
      expect(by.get(org.teamAdmin.sub)?.teams).toEqual([
        { owner_id: org.teamId, name: "Platform", role: "team_admin", source: "manual", directory_managed: false },
      ]);
      expect(by.get(org.member.sub)?.teams).toEqual([]);
      expect(by.get(synced.sub)).toMatchObject({ source: "directory", managed: false, directory_managed: true });
      expect(by.get(synced.sub)?.teams).toEqual([
        { owner_id: org.teamId, name: "Platform", role: "member", source: "directory", directory_managed: true },
      ]);
      // SSO alone does not own Bridge roles: the role stays editable, removal does not.
    expect(by.get(managed.sub)).toMatchObject({ source: "manual", managed: true, directory_managed: false });
    }
    const outsider = await person("outsider");
    expect((await call(`/v1/organizations/${org.id}/people`, { token: outsider.token, device: outsider.device })).status).toBe(404);
    // Any member reads who is here, never how they got here or who manages them.
    for (const who of [org.teamAdmin, org.member]) {
      const listed = await callJson<PeopleBody>(`/v1/organizations/${org.id}/people`, { token: who.token, device: who.device });
      expect(listed.status).toBe(200);
      expect(listed.body.people).toHaveLength(6);
      for (const row of listed.body.people) expect(Object.keys(row).toSorted()).toEqual(["email", "name", "person_id", "role", "teams"]);
      expect(listed.body.people.find((row) => row.person_id === synced.sub)?.teams).toEqual([{ owner_id: org.teamId, name: "Platform", role: "member" }]);
    }
    expect((await call(`/v1/organizations/${org.id}/people?x=1`, { token: org.owner.token, device: org.owner.device })).status).toBe(400);
  });
});

interface SignInBody {
  domains: { domain: string; verified: boolean }[];
  connections: { type: string; state: string; name: string }[] | null;
  directories: { type: string; state: string; name: string }[] | null;
}

describe("sign-in status", () => {
  it("lists domains and WorkOS connections and directories without their ids", async () => {
    const org = await organization();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO organization_domains (org_id, domain, verified_at) VALUES (?1, 'acme.test', ?2)").bind(org.id, stamp()),
      env.DB.prepare("INSERT INTO organization_domains (org_id, domain, verified_at) VALUES (?1, 'acme-labs.test', NULL)").bind(org.id),
    ]);
    directory.connections.push(
      { id: "conn_1", organization_id: org.workosId, connection_type: "OktaSAML", state: "active", name: "Okta" },
      { id: "conn_2", organization_id: "org_workos_other", connection_type: "GoogleOAuth", state: "active", name: "Other" },
    );
    directory.directories.push({ id: "directory_1", organization_id: org.workosId, type: "okta scim v2.0", state: "linked", name: "Okta" });
    for (const who of [org.owner, org.admin]) {
      const status = await callJson<SignInBody>(`/v1/organizations/${org.id}/sign_in`, { token: who.token, device: who.device });
      expect(status.status).toBe(200);
      expect(status.body).toEqual({
        domains: [
          { domain: "acme-labs.test", verified: false },
          { domain: "acme.test", verified: true },
        ],
        connections: [{ type: "OktaSAML", state: "active", name: "Okta" }],
        directories: [{ type: "okta scim v2.0", state: "linked", name: "Okta" }],
      });
    }
    directory.failPaths.add("/connections");
    directory.failPaths.add("/directories");
    const down = await callJson<SignInBody>(`/v1/organizations/${org.id}/sign_in`, { token: org.owner.token, device: org.owner.device });
    expect(down.status).toBe(200);
    expect(down.body.connections).toBeNull();
    expect(down.body.directories).toBeNull();
    expect(down.body.domains).toHaveLength(2);
    directory.failPaths.delete("/connections");
    const half = await callJson<SignInBody>(`/v1/organizations/${org.id}/sign_in`, { token: org.owner.token, device: org.owner.device });
    expect(half.body.connections).toEqual([{ type: "OktaSAML", state: "active", name: "Okta" }]);
    expect(half.body.directories).toBeNull();
    directory.failPaths.clear();
    for (const who of [org.teamAdmin, org.member]) {
      expect((await call(`/v1/organizations/${org.id}/sign_in`, { token: who.token, device: who.device })).status).toBe(404);
    }
  });
});

describe("teams", () => {
  it("say which ones a directory group owns", async () => {
    const org = await organization();
    await env.DB.prepare("UPDATE owners SET directory_group_id = 'directory_group_1' WHERE id = ?1").bind(org.teamId).run();
    const created = await callJson<{ team: { id: string; directory_managed: boolean } }>(`/v1/organizations/${org.id}/teams`, {
      method: "POST",
      token: org.owner.token,
      device: org.owner.device,
      body: { name: "Design" },
    });
    expect(created.status).toBe(201);
    expect(created.body.team.directory_managed).toBe(false);
    const renamed = await callJson<{ team: { directory_managed: boolean } }>(
      `/v1/organizations/${org.id}/teams/${created.body.team.id}`,
      { method: "PATCH", token: org.owner.token, device: org.owner.device, body: { name: "Design team" } },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body.team.directory_managed).toBe(false);
    const listed = await callJson<{ teams: { id: string; directory_managed: boolean }[] }>(`/v1/organizations/${org.id}/teams`, {
      token: org.admin.token,
      device: org.admin.device,
    });
    expect(listed.body.teams.map((team) => [team.id, team.directory_managed])).toEqual([
      [org.teamId, true],
      [created.body.team.id, false],
    ]);
  });
});
