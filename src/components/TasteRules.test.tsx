// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { CloudOwner, MemoryRecord, Playbook, PlaybookDraft } from "../protocol/generated/protocol";
import { TasteRules } from "./TasteRules";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const flush = async () => { for (let index = 0; index < 6; index += 1) await Promise.resolve(); };

const rule = (id: string, over: Partial<MemoryRecord>): MemoryRecord => ({
  id, scopeKey: "project:octo/repo", kind: "review_avoid", body: `Rule ${id}`, provenance: "model_proposal", status: "active",
  validFrom: "2026-11-01T00:00:00Z", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", layer: "taste", ...over,
});

function mockRules(options?: { owners?: CloudOwner[]; extraActive?: MemoryRecord[]; tasteSync?: boolean; drafts?: PlaybookDraft[]; mine?: Playbook[] }) {
  let proposed = [rule("learned", { status: "proposed", body: "Don't ask for a doc comment on `helper`.", evidenceCount: 5, rationale: "Dropped on every PR." })];
  let active = [
    rule("mine", { scopeKey: "account:local", kind: "code_prefer", body: "No `unwrap()` outside tests", provenance: "user_explicit" }),
    rule("repo", { scopeKey: "project:octo/repo", kind: "review_prefer", body: "Flag bounds checks that use `<=`", evidenceCount: 3, pathGlobs: ["src/**"] }),
    ...(options?.extraActive ?? []),
  ];
  let paused: MemoryRecord[] = [];
  vi.spyOn(bridgeApi, "listTasteRules").mockImplementation(async status => ({
    rules: status === "proposed" ? proposed : status === "paused" ? paused : active,
    neverUsed: status === "active" ? ["repo"] : [],
  }));
  vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue({
    available: true,
    syncing: false,
    collections: [{ collection: "taste_rule", enabled: options?.tasteSync ?? Boolean(options?.owners), pending: 0 }],
  });
  const listOwners = vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: options?.owners ?? [] });
  const share = vi.spyOn(bridgeApi, "shareTasteRule").mockResolvedValue({ recordId: "shared-1", teamOwnerId: "team:eng", teamName: "Engineering" });
  const state = vi.spyOn(bridgeApi, "setTasteRuleState").mockImplementation(async (id, change) => {
    if (change.state === "paused") {
      const moved = active.find(item => item.id === id)!;
      active = active.filter(item => item.id !== id);
      paused = [{ ...moved, status: "paused", pausedReason: "Paused by you." }, ...paused];
    }
    if (change.state === "active") {
      const moved = paused.find(item => item.id === id)!;
      paused = paused.filter(item => item.id !== id);
      active = [{ ...moved, status: "active", pausedReason: undefined }, ...active];
    }
    if (change.pinned !== undefined) active = active.map(item => item.id === id ? { ...item, pinned: change.pinned } : item);
    return rule(id, {});
  });
  const supersede = vi.spyOn(bridgeApi, "supersedeMemoryRecord").mockImplementation(async (id, body) => {
    active = active.map(item => item.id === id ? { ...item, body } : item);
    return rule(id, { body });
  });
  vi.spyOn(bridgeApi, "getTasteEvidence").mockResolvedValue({
    signals: [
      { id: "s1", at: "2026-10-01T00:00:00Z", source: "review_decision", verdict: "kept", title: "Bounds check uses <=", path: "src/get.rs", prNumber: 101, weight: 1 },
      { id: "s2", at: "2026-10-02T00:00:00Z", source: "review_fixed", verdict: "fixed", title: "Bounds check uses <=", path: "src/get.rs", prNumber: 102, weight: 1 },
    ],
    swept: 1,
  });
  const review = vi.spyOn(bridgeApi, "reviewMemoryRecords").mockImplementation(async (approve, _reject, scopeKey) => {
    const moved = proposed.filter(item => approve.includes(item.id));
    proposed = proposed.filter(item => !approve.includes(item.id) && !_reject.includes(item.id));
    active = [...moved.map(item => ({ ...item, status: "active" })), ...active];
    return { scopeKey: scopeKey ?? "account:local", approved: approve, rejected: _reject, refused: [] };
  });
  const add = vi.spyOn(bridgeApi, "addTasteRule").mockImplementation(async params => rule("new", { ...params, provenance: "user_explicit" }));
  const remove = vi.spyOn(bridgeApi, "deleteMemoryRecord").mockImplementation(async id => {
    active = active.filter(item => item.id !== id);
    return rule(id, { status: "deleted" });
  });
  let mine = options?.mine ?? [];
  let drafts = options?.drafts ?? [];
  const listMine = vi.spyOn(bridgeApi, "listMyPlaybooks").mockImplementation(async () => ({ proposals: mine, active: [], maxOpenProposals: 5 }));
  vi.spyOn(bridgeApi, "listPlaybookDrafts").mockImplementation(async () => ({ drafts }));
  const propose = vi.spyOn(bridgeApi, "proposePlaybook").mockImplementation(async params => {
    const made: Playbook = { playbookId: `pb_${mine.length + 1}`, status: "candidate", targetOwnerId: params.targetOwnerId, title: params.title, text: params.text };
    mine = [made, ...mine];
    return made;
  });
  const resolve = vi.spyOn(bridgeApi, "resolvePlaybookDraft").mockImplementation(async params => {
    const draft = drafts.find(item => item.draftId === params.draftId)!;
    drafts = drafts.filter(item => item.draftId !== params.draftId);
    if (params.action === "discard") return { drafts };
    const made: Playbook = { playbookId: `pb_${mine.length + 1}`, status: "candidate", targetOwnerId: params.targetOwnerId ?? draft.targetOwnerId ?? "", title: draft.title };
    mine = [made, ...mine];
    return { drafts, proposed: made };
  });
  return { review, add, remove, state, supersede, listOwners, share, listMine, propose, resolve };
}

async function mount(onError = vi.fn(), onCount = vi.fn()) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<TasteRules onError={onError} onCount={onCount} />); await flush(); });
  return { onError, onCount };
}

const button = (scope: ParentNode, name: string) => [...scope.querySelectorAll("button")].find(candidate => candidate.textContent?.trim().startsWith(name) || candidate.getAttribute("aria-label")?.startsWith(name))!;
const row = (id: string) => host!.querySelector<HTMLElement>(`[data-taste-rule="${id}"]`)!;
const type = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  await act(async () => { setter.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); await flush(); });
};

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.restoreAllMocks();
});

describe("TasteRules", () => {
  it("lists learned rules waiting for you, with where they came from, and approves one", async () => {
    const { review } = mockRules();
    const { onCount } = await mount();
    expect(onCount).toHaveBeenLastCalledWith(1);
    const waiting = host!.querySelector('[aria-label="Taste rules waiting for you"]')!;
    expect(waiting.textContent).toContain("Review · don't raise");
    expect(waiting.textContent).toContain("Don't ask for a doc comment on `helper`.");
    expect(waiting.textContent).toContain("octo/repo");
    expect(waiting.textContent).toContain("Dropped on every PR.");
    await act(async () => { button(row("learned"), "Approve").click(); await flush(); });
    expect(review).toHaveBeenCalledWith(["learned"], [], "project:octo/repo");
    expect(host!.querySelector('[aria-label="Taste rules waiting for you"]')).toBeNull();
    expect(onCount).toHaveBeenLastCalledWith(0);
    expect(host!.querySelector('[aria-label="Taste rules for octo/repo"]')!.textContent).toContain("doc comment");
  });

  it("groups active rules by repository, every repository last, and opens the decisions behind one", async () => {
    mockRules();
    await mount();
    const groups = [...host!.querySelectorAll('ul[aria-label^="Taste rules for"]')].map(list => list.getAttribute("aria-label"));
    expect(groups).toEqual(["Taste rules for octo/repo", "Taste rules for Every repository"]);
    expect(row("mine").textContent).toContain("Written by you");
    expect(row("repo").textContent).toContain("src/**");
    await act(async () => { button(row("repo"), "From 3 decisions").click(); await flush(); });
    const decisions = row("repo").querySelector('[aria-label="Decisions behind this rule"]')!;
    expect(decisions.textContent).toContain("Kept");
    expect(decisions.textContent).toContain("Fixed");
    expect(decisions.textContent).toContain("#102");
    expect(decisions.textContent).toContain("1 older decision no longer kept");
  });

  it("shows what you said, and when, behind a rule learned from a correction", async () => {
    mockRules({ extraActive: [rule("said", { kind: "code_prefer", body: "Run the changed tests only.", evidenceCount: 1 })] });
    vi.spyOn(bridgeApi, "getTasteEvidence").mockResolvedValue({
      signals: [{ id: "c1", at: "2026-12-01T10:00:00Z", source: "chat_correction", verdict: "corrected", title: "stop running the whole suite", weight: 1 }],
      swept: 0,
    });
    await mount();
    expect(row("said").textContent).toContain("Agents · do it this way");
    await act(async () => { button(row("said"), "From 1 decision").click(); await flush(); });
    const said = row("said").querySelector('[aria-label="Decisions behind this rule"]')!;
    expect(said.textContent).toContain("You said");
    expect(said.querySelector("q")?.textContent).toBe("stop running the whole suite");
    expect(said.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-01T10:00:00Z");
  });

  it("offers to learn from a chat only when it is given chats", async () => {
    mockRules();
    await mount();
    expect(button(host!, "Learn from a chat")).toBeUndefined();
    await act(async () => { root!.render(<TasteRules onError={vi.fn()} chats={[{ id: "c", title: "Checkout page" }]} />); await flush(); });
    await act(async () => { button(host!, "Learn from a chat").click(); await flush(); });
    expect(document.body.querySelector('[aria-label="Chats to learn from"]')!.textContent).toContain("Checkout page");
  });

  it("shows a rule learned while the tab is open", async () => {
    let changed = () => {};
    vi.spyOn(bridgeApi, "onMemoryChanged").mockImplementation(async handler => { changed = handler as () => void; return () => {}; });
    mockRules();
    await mount();
    expect(row("said")).toBeNull();
    vi.spyOn(bridgeApi, "listTasteRules").mockImplementation(async status => ({ rules: status === "active" ? [rule("said", { kind: "code_prefer" })] : [] }));
    await act(async () => { changed(); await flush(); });
    expect(row("said")).not.toBeNull();
  });

  it("writes a rule for a repository or for every repository, and deletes one", async () => {
    const { add, remove } = mockRules();
    await mount();
    await act(async () => { button(host!, "New rule").click(); await flush(); });
    await act(async () => { button(host!, "Agents · do it this way").click(); await flush(); });
    await type(host!.querySelector<HTMLTextAreaElement>('[aria-label="Rule"]')!, "Prefer early returns");
    await type(host!.querySelector<HTMLInputElement>('[aria-label="Repository"]')!, "octo/repo");
    await type(host!.querySelector<HTMLInputElement>('[aria-label="Paths"]')!, "src/**, , tests/**");
    await act(async () => { button(host!, "Save rule").click(); await flush(); });
    expect(add).toHaveBeenCalledWith({ scopeKey: "project:octo/repo", kind: "code_prefer", body: "Prefer early returns", pathGlobs: ["src/**", "tests/**"] });

    // The repository and kind stay for the next rule; this one is for every repository.
    await act(async () => { button(host!, "New rule").click(); await flush(); });
    expect(host!.querySelector<HTMLInputElement>('[aria-label="Repository"]')!.value).toBe("octo/repo");
    await act(async () => { button(host!, "Review · don't raise").click(); await flush(); });
    await type(host!.querySelector<HTMLInputElement>('[aria-label="Repository"]')!, "");
    await type(host!.querySelector<HTMLTextAreaElement>('[aria-label="Rule"]')!, "Skip import-order nits");
    await act(async () => { button(host!, "Save rule").click(); await flush(); });
    expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ scopeKey: "account:local", kind: "review_avoid" }));

    await act(async () => { button(row("mine"), "Delete rule").click(); await flush(); });
    expect(remove).toHaveBeenCalledWith("mine");
    expect(row("mine")).toBeNull();
  });

  it("shows trust and rules never used, and pauses, resumes, pins and edits", async () => {
    const { state, supersede } = mockRules();
    await mount();
    expect(row("repo").textContent).toContain("Trust 0.0");
    expect(row("repo").textContent).toContain("Never used");
    expect(row("mine").textContent).not.toContain("Trust");
    expect(button(row("mine"), "Pin rule")).toBeUndefined();

    await act(async () => { button(row("repo"), "Pin rule").click(); await flush(); });
    expect(state).toHaveBeenLastCalledWith("repo", { pinned: true });
    expect(row("repo").textContent).toContain("Learned · pinned");

    await act(async () => { button(row("repo"), "Edit rule").click(); await flush(); });
    await type(row("repo").querySelector<HTMLTextAreaElement>("textarea")!, "Flag bounds checks that use `<=` on a length");
    await act(async () => { button(row("repo"), "Save").click(); await flush(); });
    expect(supersede).toHaveBeenCalledWith("repo", "Flag bounds checks that use `<=` on a length");

    await act(async () => { button(row("repo"), "Pause rule").click(); await flush(); });
    expect(state).toHaveBeenLastCalledWith("repo", { state: "paused" });
    const resting = host!.querySelector('[aria-label="Paused taste rules"]')!;
    expect(resting.textContent).toContain("Paused by you.");
    await act(async () => { button(resting, "Resume").click(); await flush(); });
    expect(state).toHaveBeenLastCalledWith("repo", { state: "active" });
    expect(host!.querySelector('[aria-label="Paused taste rules"]')).toBeNull();
  });

  it("previews a repository's rule files, writes them, and reads them back", async () => {
    mockRules();
    const section = "<!-- bridge:taste:start v1 -->\n## Review rules (from Bridge)\n\n- Flag bounds checks <!-- id:repo kind:review_prefer -->\n<!-- bridge:taste:end -->\n";
    const exported = vi.spyOn(bridgeApi, "exportTasteRules").mockImplementation(async params => ({
      checkouts: [{ workspaceId: "w", title: "Repo", path: "/code/repo" }],
      workspaceId: "w",
      files: [
        { path: "AGENTS.md", before: "# Agents\n", after: "# Agents\n", changed: false },
        { path: ".cursor/BUGBOT.md", before: "", after: section, changed: !params.write },
      ],
    }));
    const imported = vi.spyOn(bridgeApi, "importTasteRules").mockImplementation(async params => ({
      checkouts: [], workspaceId: "w", added: params.apply ? [] : ["Prefer early returns"], updated: [], missing: params.apply ? [] : ["mine"],
    }));
    await mount();
    expect(button(host!, "Files")).toBeDefined();
    await act(async () => { button(host!, "Files").click(); await flush(); });
    const panel = host!.querySelector('[aria-label="Files for octo/repo"]')!;
    expect(exported).toHaveBeenCalledWith({ scopeKey: "project:octo/repo", write: false });
    expect(panel.textContent).toContain("/code/repo");
    expect(panel.textContent).toContain("AGENTS.mdup to date");
    expect(panel.textContent).toContain(".cursor/BUGBOT.mdwill be created");
    expect(panel.querySelector("pre")!.textContent).toContain("Flag bounds checks");
    await act(async () => { button(panel, "Write files").click(); await flush(); });
    expect(exported).toHaveBeenLastCalledWith({ scopeKey: "project:octo/repo", workspaceId: "w", write: true });
    expect(panel.textContent).toContain("Wrote .cursor/BUGBOT.md.");

    await act(async () => { button(panel, "Read back from files").click(); await flush(); });
    const changes = panel.querySelector('[aria-label="What the files would change"]')!;
    expect(changes.textContent).toContain("New Prefer early returns");
    expect(changes.textContent).toContain("1 rule is not in the files. Nothing is deleted");
    await act(async () => { button(changes, "Apply").click(); await flush(); });
    expect(imported).toHaveBeenLastCalledWith({ scopeKey: "project:octo/repo", workspaceId: "w", apply: true });
    expect(panel.textContent).toContain("Your rules now match the files.");
  });

  it("points out answers you keep repeating, grants nothing, and turns a decline into a rule", async () => {
    const { add } = mockRules();
    let hints = [
      { key: "allowed|project:octo/repo|Bash|cargo test", scopeKey: "project:octo/repo", tool: "Bash", pattern: "cargo test", verdict: "allowed", count: 6, sessions: 2, lastAt: "t" },
      { key: "declined|account:local|Bash|git push", scopeKey: "account:local", tool: "Bash", pattern: "git push", verdict: "declined", count: 5, sessions: 2, lastAt: "t" },
    ];
    vi.spyOn(bridgeApi, "listPermissionSuggestions").mockImplementation(async () => ({ suggestions: hints }));
    const dismiss = vi.spyOn(bridgeApi, "dismissPermissionSuggestion").mockImplementation(async key => {
      hints = hints.filter(item => item.key !== key);
      return { suggestions: hints };
    });
    await mount();
    const list = host!.querySelector('[aria-label="Suggestions from your approvals"]')!;
    expect(list.textContent).toContain("You allowed Bash `cargo test` 6 times in 2 chats (octo/repo).");
    expect(list.textContent).toContain("Bridge grants nothing on its own.");
    expect(list.textContent).toContain("You declined Bash `git push` 5 times in 2 chats (Every repository).");
    const allowed = host!.querySelector<HTMLElement>('[data-suggestion="allowed|project:octo/repo|Bash|cargo test"]')!;
    expect(button(allowed, "Make it a rule")).toBeUndefined();
    const declined = host!.querySelector<HTMLElement>('[data-suggestion="declined|account:local|Bash|git push"]')!;
    await act(async () => { button(declined, "Make it a rule").click(); await flush(); });
    expect(add).toHaveBeenCalledWith({ scopeKey: "account:local", kind: "code_prefer", body: "Don't run `git push` without asking me first." });
    expect(dismiss).toHaveBeenCalledWith("declined|account:local|Bash|git push");
    await act(async () => { button(host!.querySelector<HTMLElement>('[data-suggestion^="allowed"]')!, "Dismiss").click(); await flush(); });
    expect(host!.querySelector('[aria-label="Suggestions from your approvals"]')).toBeNull();
  });

  it("shows org, team, and locked badges and hides mutating controls on read-only shared rules", async () => {
    mockRules({
      owners: [
        { id: "org:acme", kind: "org", name: "Acme", role: "member" },
        { id: "team:eng", kind: "team", name: "Engineering", role: "member", parentOwnerId: "org:acme" },
      ],
      extraActive: [
        rule("org-locked", {
          scopeKey: "account:local",
          kind: "code_prefer",
          body: "Never log secrets",
          visibility: "org",
          cloudOwnerId: "org:acme",
          cloudOwnerName: "Acme",
          locked: true,
          readOnly: true,
        }),
        rule("team-ro", {
          scopeKey: "account:local",
          kind: "review_prefer",
          body: "Require migration rollback notes",
          visibility: "team",
          cloudOwnerId: "team:eng",
          cloudOwnerName: "Engineering",
          readOnly: true,
        }),
      ],
    });
    await mount();

    const orgRow = row("org-locked");
    expect(orgRow.textContent).toContain("Org · Acme");
    expect(orgRow.textContent).toContain("Locked");
    expect(orgRow.textContent).toContain("Locked by Acme · read-only");
    expect(orgRow.textContent).not.toContain("Organization policy");
    expect(button(orgRow, "Edit rule")).toBeUndefined();
    expect(button(orgRow, "Pause rule")).toBeUndefined();
    expect(button(orgRow, "Delete rule")).toBeUndefined();
    expect(button(orgRow, "Share with team")).toBeUndefined();

    const teamRow = row("team-ro");
    expect(teamRow.textContent).toContain("Team · Engineering");
    expect(teamRow.textContent).toContain("Team rule · read-only");
    expect(button(teamRow, "Edit rule")).toBeUndefined();
    expect(button(teamRow, "Delete rule")).toBeUndefined();
    expect(button(teamRow, "Share with team")).toBeUndefined();
  });

  it("shares a personal rule with a selected team and surfaces share errors", async () => {
    mockRules();
    await mount();
    expect(button(row("mine"), "Share with team")).toBeUndefined();
    act(() => root?.unmount());
    host?.remove();
    vi.restoreAllMocks();

    const { share } = mockRules({
      owners: [
        { id: "org:acme", kind: "org", name: "Acme", role: "member" },
        { id: "team:eng", kind: "team", name: "Engineering", role: "member", parentOwnerId: "org:acme" },
        { id: "team:core", kind: "team", name: "Core", role: "member", parentOwnerId: "team:eng" },
      ],
    });
    await mount();

    await act(async () => { button(row("mine"), "Share with team").click(); await flush(); });
    expect(document.body.textContent).toContain("Share rule with team");
    expect(document.body.textContent).toContain("Copies this rule to the team in Bridge Cloud.");

    const coreOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent?.includes("Core"))!;
    await act(async () => { coreOption.click(); await flush(); });
    expect(coreOption.getAttribute("aria-checked")).toBe("true");

    share.mockRejectedValueOnce("Sharing requires team admin approval.");
    const submit = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(item => item.textContent?.trim() === "Share with team")!;
    await act(async () => { submit().click(); await flush(); });
    expect(document.body.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("team admin approval");

    await act(async () => { submit().click(); await flush(); });
    expect(share).toHaveBeenLastCalledWith("mine", "team:core");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(host!.querySelector('[role="status"]')?.textContent).toContain("Shared rule with Core.");
  });
  describe("team playbooks", () => {
    const ORGS: CloudOwner[] = [
      { id: "own_acme", kind: "org", name: "Acme", role: "member", orgId: "org_1" },
      { id: "own_platform", kind: "team", name: "Platform", role: "member", orgId: "org_1", parentOwnerId: "own_acme" },
    ];
    const draft = (id: string, over: Partial<PlaybookDraft> = {}): PlaybookDraft => ({
      draftId: id, orgId: "org_1", orgName: "Acme", title: `Draft ${id}`, text: `Text of ${id}`, ruleKind: "code_prefer", sessionId: "chat_1", createdAt: "2026-12-17T00:00:00Z", ...over,
    });
    const dialogButton = (name: string) => [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(item => item.textContent?.trim() === name)!;

    it("proposes a personal rule for an admin to decide, even with Taste rules sync off", async () => {
      const { propose, listMine } = mockRules({ owners: ORGS, tasteSync: false });
      await mount();
      expect(button(row("mine"), "Share with team")).toBeUndefined();
      await act(async () => { button(row("mine"), "Propose to my team").click(); await flush(); });
      expect(document.body.textContent).toContain("An admin of the team reviews it");
      expect(document.body.querySelector<HTMLInputElement>('[aria-label="Title"]')?.value).toBe("No `unwrap()` outside tests");
      const platform = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent?.includes("Platform"))!;
      expect(platform.getAttribute("aria-checked")).toBe("true");
      const org = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent?.includes("whole organization"))!;
      await act(async () => { org.click(); await flush(); });
      await act(async () => { dialogButton("Propose").click(); await flush(); });
      expect(propose).toHaveBeenCalledWith({ orgId: "org_1", targetOwnerId: "own_acme", title: "No `unwrap()` outside tests", text: "No `unwrap()` outside tests", ruleKind: "code_prefer", pathGlobs: [] });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
      expect(host!.querySelector('[role="status"]')?.textContent).toContain("Proposed to Acme. An admin decides it");
      expect(listMine.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(host!.querySelector('[aria-label="My proposals"] [data-status]')?.textContent).toBe("Waiting for an admin");
    });

    it("shows an admin's reason on a declined proposal", async () => {
      mockRules({ owners: ORGS, mine: [{ playbookId: "pb_9", status: "dismissed", comment: "Covered by CI", title: "Lint", targetOwnerId: "own_platform" }] });
      await mount();
      expect(host!.querySelector('[data-playbook="pb_9"]')?.textContent).toContain("Declined: Covered by CI");
      expect(host!.querySelector('[data-playbook="pb_9"]')?.textContent).toContain("Platform");
    });

    it("sends nothing a chat drafted until the person sends it, and discards on request", async () => {
      const { resolve, propose } = mockRules({ owners: ORGS, drafts: [draft("pd_1", { targetOwnerId: "own_platform", targetName: "Platform" }), draft("pd_2")] });
      await mount();
      expect(resolve).not.toHaveBeenCalled();
      expect(propose).not.toHaveBeenCalled();
      const drafts = host!.querySelector<HTMLElement>('[aria-label="Playbook drafts"]')!;
      expect(drafts.textContent).toContain("For Platform · drafted in a chat");
      const unpicked = host!.querySelector<HTMLElement>('[data-playbook-draft="pd_2"]')!;
      expect(button(unpicked, "Send draft").disabled).toBe(true);
      await act(async () => { button(host!.querySelector<HTMLElement>('[data-playbook-draft="pd_1"]')!, "Send draft").click(); await flush(); });
      expect(resolve).toHaveBeenLastCalledWith({ draftId: "pd_1", action: "send", targetOwnerId: "own_platform" });
      expect(host!.textContent).toContain("Sent: Draft pd_1. An admin decides it.");
      await act(async () => { button(host!.querySelector<HTMLElement>('[data-playbook-draft="pd_2"]')!, "Discard draft").click(); await flush(); });
      expect(resolve).toHaveBeenLastCalledWith({ draftId: "pd_2", action: "discard", targetOwnerId: null });
      expect(host!.querySelector('[aria-label="Playbook drafts"]')).toBeNull();
    });

    const draftButton = () => [...host!.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === "Draft with an agent");

    it("offers Draft with an agent to admins only", async () => {
      mockRules({ owners: ORGS });
      await mount();
      expect(draftButton()).toBeUndefined();
      act(() => root?.unmount());
      host?.remove();
      vi.restoreAllMocks();

      mockRules({ owners: [ORGS[0]!, { ...ORGS[1]!, role: "team_admin" }, { id: "own_infra", kind: "team", name: "Infra", role: "member", orgId: "org_1", parentOwnerId: "own_acme" }] });
      await mount();
      expect(draftButton()).toBeDefined();
      await act(async () => { draftButton()!.click(); await flush(); });
      // A team admin drafts for their own team only, not the organization or another team.
      const choices = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="radio"]')].map(item => item.textContent);
      expect(choices).toEqual(["Platform · Acme"]);
    });

    it("drafts for the chosen target and reports each outcome", async () => {
      mockRules({ owners: [{ ...ORGS[0]!, role: "org_admin" }, ORGS[1]!] });
      const run = vi.spyOn(bridgeApi, "draftOrgPlaybook")
        .mockResolvedValueOnce({ status: "ready", playbook: { playbookId: "pbk_1", status: "candidate", targetOwnerId: "own_platform", title: "Read tool errors first" } })
        .mockResolvedValueOnce({ status: "nothing", detail: "Nothing stands out this month." })
        .mockResolvedValueOnce({ status: "failed", detail: "The model's rule was refused twice. A playbook may not hold a URL." });
      await mount();
      await act(async () => { draftButton()!.click(); await flush(); });
      expect(document.body.textContent).toContain("figures only: no prompts, no code, no names");
      const choices = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="radio"]')];
      expect(choices.map(item => item.textContent)).toEqual(["Acme (whole organization)", "Platform · Acme"]);
      expect(choices[1]!.getAttribute("aria-checked")).toBe("true");
      await act(async () => { dialogButton("Draft").click(); await flush(); });
      expect(run).toHaveBeenLastCalledWith({ orgId: "org_1", targetOwnerId: "own_platform" });
      const outcome = () => document.body.querySelector<HTMLElement>('[role="dialog"] [data-outcome]');
      expect(outcome()?.dataset.outcome).toBe("done");
      expect(outcome()?.textContent).toBe("Drafted for Platform: Read tool errors first. Review it in the console under Playbooks; nothing reaches the team until an admin publishes it.");
      await act(async () => { choices[0]!.click(); await flush(); });
      await act(async () => { dialogButton("Draft again").click(); await flush(); });
      expect(run).toHaveBeenLastCalledWith({ orgId: "org_1", targetOwnerId: "own_acme" });
      expect(outcome()?.textContent).toBe("Nothing worth proposing for Acme. Nothing stands out this month.");
      await act(async () => { dialogButton("Draft again").click(); await flush(); });
      expect(outcome()?.dataset.outcome).toBe("failed");
      expect(outcome()?.getAttribute("role")).toBe("alert");
      expect(outcome()?.textContent).toContain("A playbook may not hold a URL.");
    });
  });
});
