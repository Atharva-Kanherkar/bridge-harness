// Team and organization skills for mock mode: the owners `syncMock` lists
// (Acme, Engineering, Platform) with a few skills, and installs kept in
// memory. Rust checks paths, writes files and talks to Bridge Cloud; this
// mirrors only what the Skills page relies on.
import type { SharedSkill, SharedSkillList, SharedSkillPublishPreview, SkillProvider } from "./protocol/generated/protocol";
import type { CommunitySkill, PersonalSkill, SkillAction, SkillActionResult, SkillPreview } from "./types";

const ME = "user_demo";
const UNREVIEWED = "Written by a teammate. Bridge has not reviewed it.";

type File = { path: string; text: string };
type Stored = Omit<SharedSkill, "installs" | "mine"> & { files: File[] };
type Install = { version: number; rev: number; previous?: { version: number; rev: number } };
type Consent =
  | { kind: "install"; skill: Stored; targets: SkillProvider[] }
  | { kind: "local"; id: string; action: SkillAction; targets: SkillProvider[] }
  | { kind: "publish"; ownerId: string; skill: PersonalSkill; files: File[]; replaces?: string };

const bytesOf = (files: File[]) => files.reduce((sum, file) => sum + new TextEncoder().encode(file.text).length, 0);

function stored(ownerId: string, recordId: string, name: string, slug: string, description: string, author: [string, string], version: number, harnesses: SkillProvider[], files: File[]): Stored {
  return {
    id: `shared:${ownerId}:${recordId}`, recordId, ownerId, name, slug, description, harnesses,
    authorPersonId: author[0], authorName: author[1], version, rev: version, updatedAt: "2026-12-18T09:30:00.000Z",
    fileCount: files.length, bytes: bytesOf(files), files,
  };
}

function seed(): Stored[] {
  return [
    stored("own_team_eng", "skl_00000000000000000000000000000001", "Release notes", "release-notes", "Write release notes from merged pull requests in our house style.", ["user_dee", "Dee Park"], 3, ["claude", "codex"], [
      { path: "SKILL.md", text: "---\nname: release-notes\ndescription: Write release notes from merged pull requests in our house style.\n---\n\nRead the merged pull requests since the last tag, group them by area, and write one line per change.\n" },
      { path: "scripts/changelog.sh", text: "#!/bin/sh\ngit log --merges --oneline \"$(git describe --tags --abbrev=0)\"..HEAD\n" },
    ]),
    stored("own_team_eng", "skl_00000000000000000000000000000002", "PR review checklist", "pr-review-checklist", "What we check before approving a pull request.", [ME, "Ada Lovelace"], 1, ["claude", "codex", "opencode"], [
      { path: "SKILL.md", text: "---\nname: pr-review-checklist\ndescription: What we check before approving a pull request.\n---\n\n- Tests cover the change\n- No secrets in the diff\n" },
    ]),
    stored("own_org_acme", "skl_00000000000000000000000000000003", "Incident write-up", "incident-write-up", "Turn an incident channel into a blameless write-up.", ["user_ben", "Ben Ito"], 2, ["claude", "codex"], [
      { path: "SKILL.md", text: "---\nname: incident-write-up\ndescription: Turn an incident channel into a blameless write-up.\n---\n\nSummary, timeline, impact, what went well, what to change.\n" },
      { path: "template.md", text: "# Incident\n\n## Summary\n\n## Timeline\n" },
    ]),
  ];
}

let skills = seed();
let sequence = 3;
const installs = new Map<string, Install>();
const consents = new Map<string, Consent>();
const key = (id: string, provider: SkillProvider) => `${id}|${provider}`;

function view(skill: Stored): SharedSkill {
  const { files: _files, ...meta } = skill;
  return {
    ...structuredClone(meta),
    mine: skill.authorPersonId === ME,
    installs: skill.harnesses.map(provider => {
      const install = installs.get(key(skill.id, provider));
      return {
        provider, installed: !!install, installedVersion: install?.version ?? null,
        updateAvailable: !!install && install.rev < skill.rev, rollbackAvailable: !!install?.previous,
      };
    }),
  };
}

export function mockListSharedSkills(ownerId: string): SharedSkillList {
  return { ownerId, disabled: false, skills: skills.filter(skill => skill.ownerId === ownerId).reverse().map(view) };
}

export function mockPreviewSharedSkillPublish(skill: PersonalSkill | undefined, ownerId: string): SharedSkillPublishPreview {
  if (!skill) throw new Error("That Personal skill is no longer on this Mac.");
  const slug = skill.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const existing = skills.find(item => item.ownerId === ownerId && item.slug === slug);
  if (existing && existing.authorPersonId !== ME) throw new Error(`${existing.authorName ?? "A teammate"} already shared a skill named ${slug} here. Rename your skill's folder to share yours.`);
  const files = [
    { path: "SKILL.md", text: `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.description}\n` },
    { path: "reference/examples.md", text: "# Examples\n\nTwo worked examples.\n" },
  ];
  const confirmationId = crypto.randomUUID();
  consents.set(confirmationId, { kind: "publish", ownerId, skill, files, replaces: existing?.recordId });
  return {
    confirmationId, expiresAt: new Date(Date.now() + 300_000).toISOString(), ownerId, name: skill.name, slug, description: skill.description,
    harnesses: skill.providers, files: files.map(file => ({ path: file.path, bytes: bytesOf([file]) })),
    leftOut: [{ path: ".DS_Store", reason: "hidden" }], bytes: bytesOf(files), replacesVersion: existing?.version ?? null,
  };
}

export function mockPublishSharedSkill(confirmationId: string): SharedSkill {
  const consent = consents.get(confirmationId);
  consents.delete(confirmationId);
  if (consent?.kind !== "publish") throw new Error("Skill confirmation is missing, expired, or already used");
  const slug = consent.skill.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const earlier = skills.find(item => item.ownerId === consent.ownerId && item.recordId === consent.replaces);
  if (earlier) {
    Object.assign(earlier, { files: consent.files, version: earlier.version + 1, rev: earlier.rev + 1, fileCount: consent.files.length, bytes: bytesOf(consent.files), updatedAt: new Date().toISOString() });
    return view(earlier);
  }
  sequence += 1;
  const made = stored(consent.ownerId, `skl_${String(sequence).padStart(32, "0")}`, consent.skill.name, slug, consent.skill.description, [ME, "Ada Lovelace"], 1, consent.skill.providers, consent.files);
  skills.push(made);
  return view(made);
}

export function mockRemoveSharedSkill(ownerId: string, recordId: string): SharedSkillList {
  skills = skills.filter(skill => !(skill.ownerId === ownerId && skill.recordId === recordId));
  return mockListSharedSkills(ownerId);
}

function card(skill: Stored): CommunitySkill {
  const shown = view(skill);
  // As the core says it: name every file that is not plain Markdown.
  const runnable = skill.files.filter(file => !/\.(md|markdown)$/i.test(file.path) || file.text.trimStart().startsWith("#!")).map(file => file.path);
  const access = runnable.length === 0 ? "Markdown only, but its instructions can still ask an agent to run commands"
    : `Includes files an agent may run: ${runnable.slice(0, 3).join(", ")}${runnable.length > 3 ? ` and ${runnable.length - 3} more` : ""}`;
  return {
    id: skill.id, slug: skill.slug, name: skill.name, description: skill.description, source: skill.authorName ?? "A teammate", sourceUrl: "",
    pinnedRef: `version ${skill.version}`, installs: 0, official: false, compatibility: skill.harnesses, fileCount: skill.files.length,
    permissions: [access], risk: "unreviewed", riskSummary: UNREVIEWED, categories: [],
    providerStates: shown.installs.map(state => ({
      provider: state.provider, installed: state.installed, managed: state.installed, installedRef: state.installedVersion ? `version ${state.installedVersion}` : null,
      updateAvailable: state.updateAvailable, rollbackAvailable: state.rollbackAvailable, receiptError: state.blocked ?? null,
    })),
  };
}

export function mockPreviewSharedSkillChange(skillId: string, action: SkillAction, targets: SkillProvider[]): SkillPreview {
  const skill = skills.find(item => item.id === skillId);
  if (!skill) throw new Error("That skill was removed from its page.");
  const confirmationId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  if (action === "install") {
    consents.set(confirmationId, { kind: "install", skill: structuredClone(skill), targets });
    return {
      confirmationId, expiresAt, action, skill: card(skill), targets, installer: "Bridge",
      changes: targets.map(provider => `Write ${skill.files.length} files to ~/.${provider === "claude" ? "claude" : "agents"}/skills/${skill.slug}`),
      shared: { ownerId: skill.ownerId, recordId: skill.recordId, authorName: skill.authorName, version: skill.version, rev: skill.rev, files: structuredClone(skill.files) },
    };
  }
  consents.set(confirmationId, { kind: "local", id: skillId, action, targets });
  return { confirmationId, expiresAt, action, skill: card(skill), targets, installer: "Bridge", changes: targets.map(provider => `${action === "rollback" ? "Roll back" : "Remove"} the copy Bridge installed for ${provider}`) };
}

/** A shared-skill consent's results, or `undefined` for any other consent. */
export function mockExecuteSharedSkillChange(confirmationId: string): SkillActionResult[] | undefined {
  const consent = consents.get(confirmationId);
  if (!consent || consent.kind === "publish") return undefined;
  consents.delete(confirmationId);
  if (consent.kind === "install") {
    return consent.targets.map(provider => {
      const earlier = installs.get(key(consent.skill.id, provider));
      installs.set(key(consent.skill.id, provider), { version: consent.skill.version, rev: consent.skill.rev, previous: earlier && { version: earlier.version, rev: earlier.rev } });
      return { provider, action: "install" as const, success: true, message: `${earlier ? "Updated" : "Installed"} ${consent.skill.name}`, error: null };
    });
  }
  return consent.targets.map(provider => {
    const earlier = installs.get(key(consent.id, provider));
    if (consent.action === "rollback" && earlier?.previous) installs.set(key(consent.id, provider), { ...earlier.previous });
    else installs.delete(key(consent.id, provider));
    return { provider, action: consent.action, success: true, message: consent.action === "rollback" ? "Rolled back" : "Removed", error: null };
  });
}

/** Test hook: start over from the seeded skills. */
export function resetMockSharedSkills() {
  skills = seed();
  installs.clear();
  consents.clear();
}
