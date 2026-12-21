// Shared skills (#1483 Part B) through the Worker: who may publish, read,
// change and remove; what a skill's files may hold; that sync never moves one;
// the policy switch and the audit rows. Contract: testing/feat-team-skills-cloud.md.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS } from "../src/validate";
import { callJson, change, FakeWorkOS, makeKey, pull, push, type SigningKey } from "./helpers";
import { join, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-skills");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Meta {
  id: string;
  owner_id: string;
  name: string;
  slug: string;
  description: string;
  harnesses: string[];
  author_person_id: string;
  author_name: string | null;
  version: number;
  rev: number;
  file_count: number;
  bytes: number;
  files?: { path: string; text: string }[];
}

interface Answer {
  skill: Meta;
  skills: Meta[];
  removed?: boolean;
  disabled?: boolean;
  error?: string;
  detail?: string;
}

const as = (who: Person) => ({ token: who.token, device: who.device });

const skill = (overrides: Record<string, unknown> = {}) => ({
  name: "Release notes",
  slug: "release-notes",
  description: "Write release notes from merged PRs.\nKeep them short.",
  harnesses: ["claude", "codex"],
  files: [
    { path: "SKILL.md", text: "---\nname: release-notes\n---\nRead the merged PRs, then write the notes." },
    { path: "scripts/collect.sh", text: "#!/bin/sh\ngh pr list --state merged\n" },
  ],
  ...overrides,
});

const publish = (who: Person, owner: string, body: unknown) =>
  callJson<Answer>(`/v1/owners/${owner}/skills`, { method: "POST", ...as(who), body });
const list = (who: Person, owner: string) => callJson<Answer>(`/v1/owners/${owner}/skills`, as(who));
const read = (who: Person, owner: string, id: string) => callJson<Answer>(`/v1/owners/${owner}/skills/${id}`, as(who));
const update = (who: Person, owner: string, id: string, body: unknown) =>
  callJson<Answer>(`/v1/owners/${owner}/skills/${id}`, { method: "PUT", ...as(who), body });
const remove = (who: Person, owner: string, id: string) =>
  callJson<Answer>(`/v1/owners/${owner}/skills/${id}`, { method: "DELETE", ...as(who) });

/** Acme: Tess and Max in team A, Bea in team B, and an outsider. */
async function world() {
  const org = await organization();
  const tess = await person("tess");
  const max = await person("max");
  const bea = await person("bea");
  for (const who of [tess, max, bea]) await join(org, who, org.ownerId);
  await join(org, tess, org.teamA);
  await join(org, max, org.teamA);
  await join(org, bea, org.teamB);
  const outsider = await person("outsider");
  return { org, tess, max, bea, outsider };
}

async function setPolicy(org: Org, patch: Record<string, unknown>) {
  const answer = await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body: patch });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

async function skillAudits(ownerId: string) {
  const rows = await env.DB.prepare(
    "SELECT action, actor_person_id AS actor, target_kind, target_id, detail FROM audit_events WHERE target_id = ?1 AND action LIKE 'skill.%' ORDER BY at, id",
  )
    .bind(ownerId)
    .all<{ action: string; actor: string; target_kind: string; target_id: string; detail: string }>();
  return rows.results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

describe("who may do what with a shared skill", () => {
  it("lets any team member publish, and every member read it, metadata in the list and files on read", async () => {
    const { org, tess, max } = await world();
    const made = await publish(tess, org.teamA, skill());
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const meta = made.body.skill;
    expect(meta.id).toMatch(/^skl_[0-9a-f]{32}$/);
    expect(meta).toMatchObject({ owner_id: org.teamA, slug: "release-notes", version: 1, rev: 1, file_count: 2, author_person_id: tess.sub });
    expect(meta.files).toBeUndefined();

    const listed = await list(max, org.teamA);
    expect(listed.status).toBe(200);
    expect(listed.body.skills).toHaveLength(1);
    expect(listed.body.skills[0]).toMatchObject({ id: meta.id, name: "Release notes", harnesses: ["claude", "codex"], file_count: 2, version: 1 });
    const textBytes = skill().files.reduce((total, file) => total + new TextEncoder().encode(file.text).byteLength, 0);
    expect(meta.bytes).toBe(textBytes);
    expect(listed.body.skills[0]?.bytes).toBe(textBytes);
    expect(JSON.stringify(listed.body)).not.toContain("gh pr list");

    const one = await read(max, org.teamA, meta.id);
    expect(one.status).toBe(200);
    expect(one.body.skill.files).toEqual(skill().files);
  });

  it("answers 404 to anyone who cannot see the team, and 400 on a personal owner", async () => {
    const { org, tess, bea, outsider } = await world();
    const made = await publish(tess, org.teamA, skill());
    for (const who of [bea, outsider]) {
      expect((await list(who, org.teamA)).status).toBe(404);
      expect((await read(who, org.teamA, made.body.skill.id)).status).toBe(404);
      expect((await publish(who, org.teamA, skill({ slug: "other" }))).status).toBe(404);
      expect((await remove(who, org.teamA, made.body.skill.id)).status).toBe(404);
    }
    const personal = await publish(tess, tess.ownerId, skill());
    expect(personal.status).toBe(400);
    expect(personal.body.error).toBe("not_shared_owner");
  });

  it("lets org members publish on the organization, and an org admin on any team", async () => {
    const { org, bea } = await world();
    expect((await publish(bea, org.ownerId, skill())).status).toBe(201);
    expect((await publish(org.admin, org.teamB, skill())).status).toBe(201);
    expect((await list(org.member, org.ownerId)).body.skills).toHaveLength(1);
  });

  it("lets only the author or an admin change or remove a skill", async () => {
    const { org, tess, max } = await world();
    const made = (await publish(tess, org.teamA, skill())).body.skill;
    const denied = await update(max, org.teamA, made.id, { ...skill({ name: "Max's" }), base_rev: 1 });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe("role_required");
    expect((await remove(max, org.teamA, made.id)).status).toBe(403);

    const byAuthor = await update(tess, org.teamA, made.id, { ...skill({ name: "Release notes v2" }), base_rev: 1 });
    expect(byAuthor.status, JSON.stringify(byAuthor.body)).toBe(200);
    expect(byAuthor.body.skill).toMatchObject({ version: 2, rev: 2, name: "Release notes v2", author_person_id: tess.sub });

    const byTeamAdmin = await update(org.teamAdmin, org.teamA, made.id, { ...skill({ description: "Tidied" }), base_rev: 2 });
    expect(byTeamAdmin.status).toBe(200);
    expect(byTeamAdmin.body.skill).toMatchObject({ version: 3, author_person_id: tess.sub });

    expect((await remove(org.admin, org.teamA, made.id)).body).toMatchObject({ removed: true, id: made.id });
    expect((await read(tess, org.teamA, made.id)).status).toBe(404);
    expect((await list(tess, org.teamA)).body.skills).toEqual([]);
  });

  it("removes a skill once when removes race each other or an update, and never answers stale", async () => {
    const { org, tess } = await world();
    for (let round = 0; round < 6; round += 1) {
      const made = (await publish(tess, org.teamA, skill({ slug: `race-${round}` }))).body.skill;
      const answers = await Promise.all([
        remove(tess, org.teamA, made.id),
        remove(org.teamAdmin, org.teamA, made.id),
        update(tess, org.teamA, made.id, { ...skill({ slug: `race-${round}`, name: "changed" }), base_rev: 1 }),
      ]);
      const removes = answers.slice(0, 2).map((answer) => answer.status);
      expect(removes.toSorted(), JSON.stringify(answers.map((answer) => answer.body))).toEqual([200, 404]);
      expect([200, 404, 409]).toContain(answers[2]?.status);
      expect((await read(tess, org.teamA, made.id)).status).toBe(404);
    }
  });

  it("gives every applied update its own version when updates race", async () => {
    const { org, tess } = await world();
    const made = (await publish(tess, org.teamA, skill())).body.skill;
    let applied = 0;
    for (let round = 1; round <= 12; round += 1) {
      // One update on the rev every caller saw, one guessing the rev after it.
      const answers = await Promise.all([
        update(tess, org.teamA, made.id, { ...skill({ name: `a${round}` }), base_rev: applied + 1 }),
        update(tess, org.teamA, made.id, { ...skill({ name: `b${round}` }), base_rev: applied + 2 }),
      ]);
      for (const answer of answers) {
        expect([200, 409], JSON.stringify(answer.body)).toContain(answer.status);
        if (answer.status === 200) applied += 1;
      }
      const now = await read(tess, org.teamA, made.id);
      expect([now.body.skill.version, now.body.skill.rev]).toEqual([applied + 1, applied + 1]);
    }
  });

  it("refuses a stale update and a slug change, and frees a slug when its skill is removed", async () => {
    const { org, tess } = await world();
    const made = (await publish(tess, org.teamA, skill())).body.skill;
    const stale = await update(tess, org.teamA, made.id, { ...skill(), base_rev: 7 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("stale");
    const renamed = await update(tess, org.teamA, made.id, { ...skill({ slug: "notes" }), base_rev: 1 });
    expect(renamed.status).toBe(400);
    expect(renamed.body.error).toBe("slug_immutable");

    const clash = await publish(tess, org.teamA, skill({ name: "Another" }));
    expect(clash.status).toBe(409);
    expect(clash.body.error).toBe("slug_taken");
    expect((await publish(tess, org.ownerId, skill())).status, "the same slug on another owner").toBe(201);

    await remove(tess, org.teamA, made.id);
    expect((await publish(tess, org.teamA, skill())).status).toBe(201);
  });

  it("holds at most 200 live skills on one owner", async () => {
    const { org, tess } = await world();
    for (let n = 0; n < 200; n += 1) {
      const made = await publish(tess, org.teamA, skill({ slug: `s-${n}`, files: [{ path: "SKILL.md", text: `${n}` }] }));
      expect(made.status).toBe(201);
    }
    const over = await publish(tess, org.teamA, skill({ slug: "one-more" }));
    expect(over.status).toBe(409);
    expect(over.body.error).toBe("too_many_skills");
  });
});

describe("what a skill's files may hold", () => {
  const refused: [string, Record<string, unknown>][] = [
    ["no SKILL.md", { files: [{ path: "README.md", text: "x" }] }],
    ["SKILL.md not at the top", { files: [{ path: "docs/SKILL.md", text: "x" }] }],
    ["a path with ..", { files: [{ path: "SKILL.md", text: "x" }, { path: "../evil.sh", text: "x" }] }],
    ["a path inside ..", { files: [{ path: "SKILL.md", text: "x" }, { path: "a/../../b", text: "x" }] }],
    ["a leading /", { files: [{ path: "SKILL.md", text: "x" }, { path: "/etc/passwd", text: "x" }] }],
    ["a backslash", { files: [{ path: "SKILL.md", text: "x" }, { path: "a\\b.md", text: "x" }] }],
    ["a . segment", { files: [{ path: "SKILL.md", text: "x" }, { path: "./a.md", text: "x" }] }],
    ["a hidden file", { files: [{ path: "SKILL.md", text: "x" }, { path: ".env", text: "x" }] }],
    ["a hidden folder", { files: [{ path: "SKILL.md", text: "x" }, { path: ".git/hooks/post-checkout", text: "x" }] }],
    ["a hidden part deeper down", { files: [{ path: "SKILL.md", text: "x" }, { path: "a/.claude/settings.json", text: "x" }] }],
    ["a part of dots", { files: [{ path: "SKILL.md", text: "x" }, { path: "a/.../b.md", text: "x" }] }],
    ["an empty segment", { files: [{ path: "SKILL.md", text: "x" }, { path: "a//b.md", text: "x" }] }],
    ["two paths that differ only in case", { files: [{ path: "SKILL.md", text: "x" }, { path: "skill.md", text: "y" }] }],
    ["a NUL in a file", { files: [{ path: "SKILL.md", text: "a\u0000b" }] }],
    ["65 files", { files: [{ path: "SKILL.md", text: "x" }, ...Array.from({ length: 64 }, (_, n) => ({ path: `f${n}.md`, text: "x" }))] }],
    ["nine folders deep", { files: [{ path: "SKILL.md", text: "x" }, { path: "a/b/c/d/e/f/g/h/i.md", text: "x" }] }],
    ["a file mode", { files: [{ path: "SKILL.md", text: "x", mode: 493 }] }],
    ["a file that is also another file's folder", { files: [{ path: "SKILL.md", text: "x" }, { path: "scripts", text: "a" }, { path: "scripts/collect.sh", text: "b" }] }],
    ["a folder that is also a later file, ignoring case", { files: [{ path: "SKILL.md", text: "x" }, { path: "scripts/collect.sh", text: "b" }, { path: "Scripts", text: "a" }] }],
    ["a file named like a deeper folder", { files: [{ path: "SKILL.md", text: "x" }, { path: "a/b", text: "a" }, { path: "A/b/c.md", text: "b" }] }],
    ["an unknown key", { author_person_id: "someone_else" }],
    ["a bad slug", { slug: "Release Notes" }],
    ["an unknown harness", { harnesses: ["cursor"] }],
    ["no harness", { harnesses: [] }],
    ["a repeated harness", { harnesses: ["claude", "claude"] }],
    ["an empty name", { name: "  " }],
    ["a control character in the name", { name: "a\tb" }],
    ["a description over 1,024 characters", { description: "x".repeat(1_025) }],
  ];
  for (const [what, overrides] of refused) {
    it(`refuses ${what}`, async () => {
      const { org, tess } = await world();
      const answer = await publish(tess, org.teamA, skill(overrides));
      expect(answer.status, JSON.stringify(answer.body)).toBe(400);
    });
  }

  it("takes a skill of exactly 512 KB and refuses one byte more", async () => {
    const { org, tess } = await world();
    const base = skill({ files: [{ path: "SKILL.md", text: "" }] });
    const stored = (text: string) => ({ ...base, files: [{ path: "SKILL.md", text }], author_person_id: tess.sub, version: 1 });
    const overhead = new TextEncoder().encode(JSON.stringify(stored(""))).byteLength;
    const fits = "x".repeat(LIMITS.maxSkillPayloadBytes - overhead);
    const exact = await publish(tess, org.teamA, { ...base, files: [{ path: "SKILL.md", text: fits }] });
    expect(exact.status, JSON.stringify(exact.body).slice(0, 200)).toBe(201);
    // The limit is on the stored payload; the size shown is the files' text.
    expect(exact.body.skill.bytes).toBe(fits.length);
    const over = await publish(tess, org.teamA, { ...base, slug: "release-notez", files: [{ path: "SKILL.md", text: `${fits}x` }] });
    expect(over.status).toBe(413);
    expect(over.body.error).toBe("payload_too_large");
  });
});

describe("sync never moves a skill", () => {
  it("refuses skill in a push and still applies the rest", async () => {
    const { org } = await world();
    const answer = await push(org.admin, [
      change({ collection: "skill", id: "skl_00000000000000000000000000000001", payload: { name: "x" } }),
      change({ collection: "settings", id: "theme" }),
    ], org.ownerId);
    expect(answer.status).toBe(200);
    expect(answer.body.results[0]).toMatchObject({ status: "refused", reason: "reserved_collection" });
    expect(answer.body.results[1]).toMatchObject({ status: "applied" });
  });

  it("leaves live and removed skills out of a pull and still pages past them", async () => {
    const { org, tess } = await world();
    await push(org.teamAdmin, [change({ id: "first" })], org.teamA);
    const kept = (await publish(tess, org.teamA, skill())).body.skill;
    const gone = (await publish(tess, org.teamA, skill({ slug: "gone" }))).body.skill;
    await remove(tess, org.teamA, gone.id);
    await push(org.teamAdmin, [change({ id: "last" })], org.teamA);

    const all = await pull(tess, "", org.teamA);
    expect(all.body.records.map((record) => record.id)).toEqual(["first", "last"]);
    expect(all.body.has_more).toBe(false);

    const first = await pull(tess, "?limit=1", org.teamA);
    expect(first.body.records.map((record) => record.id)).toEqual(["first"]);
    expect(first.body.has_more).toBe(true);
    const second = await pull(tess, `?after=${first.body.next_after}&limit=1`, org.teamA);
    expect(second.body.records.map((record) => record.id)).toEqual(["last"]);
    expect(second.body.has_more).toBe(false);
    const after = await pull(tess, `?after=${second.body.next_after}`, org.teamA);
    expect(after.body.records).toEqual([]);
    expect(kept.id).toBeDefined();
  });

  it("refuses to share or lock a skill", async () => {
    const { org, tess } = await world();
    const shared = await callJson(`/v1/owners/${org.teamA}/records:share`, {
      method: "POST",
      ...as(tess),
      body: { collection: "skill", record_id: "skl_00000000000000000000000000000001" },
    });
    expect(shared.status).toBe(400);
    expect(shared.body.error).toBe("reserved_collection");
    const made = (await publish(org.admin, org.ownerId, skill())).body.skill;
    const locked = await callJson(`/v1/owners/${org.ownerId}/records/skill/${made.id}/lock`, { method: "POST", ...as(org.admin) });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toBe("reserved_collection");
  });
});

describe("the policy switch and the audit", () => {
  it("turns publishing and members' reads off, and leaves admins able to see and remove", async () => {
    const { org, tess } = await world();
    const made = (await publish(tess, org.teamA, skill())).body.skill;
    await setPolicy(org, { collections_allowed: ["settings", "taste_rule"] });

    const blocked = await publish(tess, org.teamA, skill({ slug: "new-one" }));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toBe("policy_collections_allowed");
    expect((await list(tess, org.teamA)).status).toBe(403);
    expect((await read(tess, org.teamA, made.id)).status).toBe(403);
    expect((await update(tess, org.teamA, made.id, { ...skill(), base_rev: 1 })).status).toBe(403);

    const adminView = (await list(org.teamAdmin, org.teamA)).body;
    expect(adminView.skills).toHaveLength(1);
    expect(adminView.disabled).toBe(true);
    expect((await read(org.teamAdmin, org.teamA, made.id)).body.disabled).toBe(true);
    expect((await remove(tess, org.teamA, made.id)).status).toBe(200);

    await setPolicy(org, { collections_allowed: ["settings", "taste_rule", "skill"] });
    expect((await publish(tess, org.teamA, skill())).status).toBe(201);
    expect((await list(tess, org.teamA)).body.disabled).toBe(false);
  });

  it("audits publish, update and remove on the owner, never with file text", async () => {
    const { org, tess } = await world();
    const made = (await publish(tess, org.teamA, skill())).body.skill;
    await update(tess, org.teamA, made.id, { ...skill({ name: "v2" }), base_rev: 1 });
    await remove(org.teamAdmin, org.teamA, made.id);
    await update(tess, org.teamA, made.id, { ...skill(), base_rev: 3 });

    const rows = await skillAudits(org.teamA);
    expect(rows.map((row) => [row.action, row.actor])).toEqual([
      ["skill.publish", tess.sub],
      ["skill.update", tess.sub],
      ["skill.remove", org.teamAdmin.sub],
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({ target_kind: "owner", target_id: org.teamA });
      expect(Object.keys(row.detail).toSorted()).toEqual(["bytes", "file_count", "skill_id", "slug", "version"]);
      expect(JSON.stringify(row.detail)).not.toContain("merged PRs");
    }
    expect(rows[1]?.detail).toMatchObject({ skill_id: made.id, version: 2, file_count: 2 });
    // The same size the list and the console show: the files' text, not the stored JSON.
    const text = skill().files.reduce((total, file) => total + new TextEncoder().encode(file.text).byteLength, 0);
    expect(rows.map((row) => row.detail.bytes)).toEqual([text, text, text]);
    const pushes = await env.DB.prepare("SELECT count(*) AS n FROM audit_events WHERE target_id = ?1 AND action = 'records.push'")
      .bind(org.teamA)
      .first<{ n: number }>();
    expect(pushes?.n).toBe(0);
  });
});
