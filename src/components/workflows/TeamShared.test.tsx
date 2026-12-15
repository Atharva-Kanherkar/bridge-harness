// @vitest-environment jsdom
// Test 12 of testing/feat-workflows-team-shared.md: the Workflows page for a
// workflow a team shares. Mounted through react-dom/client + act, on the mock
// api, with the Bridge Cloud calls spied.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { CloudOwner, SyncStatus, Workflow, WorkflowRun } from "../../protocol/generated/protocol";
import { WorkflowsScreen } from "../WorkflowsScreen";
import { WorkflowDetail, WorkflowDetailActions, type WorkflowDetailProps } from "./WorkflowDetail";
import { WorkflowRunView } from "./WorkflowRunView";
import { membershipFailureText, ownerLabel, shareErrorText, writableTeams } from "./parts";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")];
const button = (label: string) => buttons().find(candidate => candidate.textContent?.trim() === label);
// A library row's button opens the workflow; it starts with the workflow's name.
const libraryRow = (name: string) => [...container.querySelectorAll<HTMLElement>('[role="table"] [role="row"]')].find(row => row.querySelector('[role="cell"]')?.textContent?.startsWith(name));
const openRow = (name: string) => libraryRow(name)?.querySelector<HTMLButtonElement>("button");
// Edit, Pause, Share, Copy and Delete live in the details toolbar's More menu.
const openMore = () => act(async () => document.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
const noop = () => {};

const ENGINEERING = { id: "own_team_eng", kind: "team", name: "Engineering" };

function makeWorkflow(overrides?: Partial<Workflow>): Workflow {
  return {
    id: "wf-1", revisionId: "rev-1", revision: 1, enabled: true, approved: false, approvedByMe: false, disabledReason: null,
    createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
    definition: {
      name: "Team standup notes", projectId: null,
      steps: [{ harness: "claude", model: "haiku", instructions: "Write three lines for standup." }],
      trigger: { kind: "manual" },
      grants: [{ server: "claude.ai Linear", read: true, write: "ask" }],
      alwaysAllow: ["mcp__claude_ai_Linear__save_issue"],
      files: "none",
      budget: { maxWallSeconds: 600, maxTurns: 24, maxToolCalls: 64, maxOutputTokens: null, costCeilingMicrousd: null },
      expectedResult: "", notify: { onSuccess: false },
    },
    ...overrides,
  };
}

/** The details page as the Workflows screen draws it: the toolbar's actions over the page. */
function renderDetail(workflow: Workflow, handlers: { onCopy?: () => void; onShare?: () => void; onApprove?: () => void; onRevoke?: (identity: string) => void } = {}) {
  const props: WorkflowDetailProps = { workflow, runs: [], projects: [], nextRunAt: null, busy: false,
    onRun: noop, onToggle: noop, onApprove: handlers.onApprove ?? noop, onEdit: noop, onDelete: noop, onOpenRun: noop,
    onCopy: handlers.onCopy, onShare: handlers.onShare, onRevoke: handlers.onRevoke };
  return act(async () => root.render(<><WorkflowDetailActions {...props}/><WorkflowDetail {...props}/></>));
}

/** Workflows sync on, and a person in two teams of one organization. */
function inTeams() {
  const status: SyncStatus = { available: true, syncing: false, collections: [{ collection: "workflow", enabled: true, pending: 0, lastSyncedAt: null }] };
  const owners: CloudOwner[] = [
    { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "org_admin" },
    { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "team_admin" },
    { id: "own_team_platform", kind: "team", name: "Platform", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "member" },
  ];
  vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue(status);
  return vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners });
}

describe("owner badge", () => {
  it("names a team or an organization, and nothing for a personal workflow", () => {
    expect(ownerLabel(ENGINEERING)).toBe("Team · Engineering");
    expect(ownerLabel({ id: "own_org_acme", kind: "org", name: "Acme" })).toBe("Org · Acme");
    expect(ownerLabel({ id: "own_team_x", kind: "team", name: "  " })).toBe("Team");
    expect(ownerLabel(null)).toBeNull();
    expect(ownerLabel(undefined)).toBeNull();
  });

  it("marks the shared workflow in the list and no personal one", async () => {
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={noop}/>));
    await settle();
    expect(libraryRow("Team standup notes")!.textContent).toContain("Team · Engineering");
    expect(libraryRow("Morning brief")!.textContent).not.toContain("Team ·");
    expect(libraryRow("Morning brief")!.textContent).not.toContain("Org ·");
  });

  it("shows on the detail of a shared workflow", async () => {
    await renderDetail(makeWorkflow({ owner: { id: "own_org_acme", kind: "org", name: "Acme" }, readOnly: true }));
    expect(container.textContent).toContain("Org · Acme");
    expect(container.textContent).toContain("Shared by Org · Acme.");
  });
});

describe("read-only shared workflow", () => {
  it("hides edit and delete and offers Copy to personal", async () => {
    const onCopy = vi.fn();
    await renderDetail(makeWorkflow({ owner: ENGINEERING, readOnly: true }), { onCopy, onShare: vi.fn() });
    await openMore();
    expect(button("Edit workflow")).toBeUndefined();
    expect(button("Delete workflow")?.getAttribute("aria-label") ?? "Delete workflow for the team").toBe("Delete workflow for the team");
    expect(document.querySelector('[aria-label="Delete workflow for the team"]')).toBeNull();
    // A team's copy is never shared again.
    expect(button("Share with team")).toBeUndefined();
    expect(container.textContent).toContain("Read-only: copy it to personal to change it.");
    await act(async () => button("Copy to personal")!.click());
    expect(onCopy).toHaveBeenCalledTimes(1);
  });

  it("lets a writer edit a shared workflow and delete it for the team", async () => {
    await renderDetail(makeWorkflow({ owner: ENGINEERING, readOnly: false }), { onCopy: noop });
    await openMore();
    expect(button("Edit workflow")).toBeDefined();
    expect(button("Delete workflow")?.getAttribute("aria-label") ?? "Delete workflow for the team").toBe("Delete workflow for the team");
    expect(document.querySelector('[aria-label="Delete workflow for the team"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Read-only");
  });

  it("tells a writer that deleting removes it for every member", async () => {
    const shared = makeWorkflow({ id: "wf-team-standup", owner: ENGINEERING, readOnly: false });
    vi.spyOn(bridgeApi, "getWorkflow").mockResolvedValue({ workflow: shared });
    const remove = vi.spyOn(bridgeApi, "deleteWorkflow").mockResolvedValue(undefined);
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={noop}/>));
    await settle();
    await act(async () => openRow("Team standup notes")!.click());
    await settle();
    await openMore();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Delete workflow for the team"]')!.click());
    await settle();
    expect(document.body.textContent).toContain("Delete this workflow for the team?");
    expect(document.body.textContent).toContain("It is removed from Team · Engineering for every member");
    await act(async () => buttons().find(candidate => candidate.textContent?.trim() === "Delete")!.click());
    await settle();
    expect(remove).toHaveBeenCalledWith("wf-team-standup");
  });

  it("keeps edit and delete on a personal workflow, with no copy", async () => {
    await renderDetail(makeWorkflow(), { onCopy: noop });
    await openMore();
    expect(button("Edit workflow")).toBeDefined();
    expect(button("Delete workflow")).toBeDefined();
    expect(button("Copy to personal")).toBeUndefined();
    expect(container.textContent).not.toContain("Shared by");
  });

  it("copies to personal and opens the new copy", async () => {
    const copy = vi.spyOn(bridgeApi, "copyWorkflowToPersonal");
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={noop}/>));
    await settle();
    await act(async () => openRow("Team standup notes")!.click());
    await settle();
    expect(container.textContent).toContain("Team · Engineering");
    await openMore();
    await act(async () => button("Copy to personal")!.click());
    await settle();
    expect(copy).toHaveBeenCalledWith("wf-team-standup");
    const saved = await copy.mock.results[0].value;
    expect(saved.workflow.id).not.toBe("wf-team-standup");
    // The copy is the person's own: no badge, editable, deletable, unapproved.
    expect(container.querySelector("h1, h2")?.textContent).toContain("Team standup notes");
    expect(container.textContent).not.toContain("Team · Engineering");
    expect(button("Approve")).toBeDefined();
    await openMore();
    expect(button("Edit workflow")).toBeDefined();
    expect(button("Delete workflow")).toBeDefined();
  });
});

describe("approval and grants are the person's own", () => {
  it("says Approve for me on a shared workflow", async () => {
    const onApprove = vi.fn();
    await renderDetail(makeWorkflow({ owner: ENGINEERING, readOnly: true }), { onApprove });
    expect(button("Approve")).toBeUndefined();
    await act(async () => button("Approve for me")!.click());
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("approving it is for you only");
  });

  it("says Approve on a personal workflow", async () => {
    await renderDetail(makeWorkflow());
    expect(button("Approve")).toBeDefined();
    expect(button("Approve for me")).toBeUndefined();
  });

  it("asks a member again when someone else approved it", async () => {
    // `approved` from an older field says yes; this person has not.
    await renderDetail(makeWorkflow({ owner: ENGINEERING, approved: true, approvedByMe: false }));
    expect(button("Approve for me")).toBeDefined();
  });

  it("lists only this person's always-allow grants, never the definition's", async () => {
    await renderDetail(makeWorkflow({ owner: ENGINEERING, myAlwaysAllow: ["mcp__claude_ai_Linear__create_comment"] }));
    expect(container.textContent).toContain("Always allowed by you");
    expect(container.textContent).toContain("create_comment");
    expect(container.textContent).not.toContain("save_issue");
  });

  it("lists nothing as always allowed when the person granted nothing", async () => {
    await renderDetail(makeWorkflow({ owner: ENGINEERING, myAlwaysAllow: [] }));
    expect(container.textContent).not.toContain("Always allowed by you");
    await renderDetail(makeWorkflow({ myAlwaysAllow: null }));
    expect(container.textContent).not.toContain("Always allowed by you");
  });
});

describe("revoking an always-allow grant", () => {
  const SEND = "mcp__claude_ai_Linear__create_comment";
  const SAVE = "mcp__claude_ai_Linear__save_issue";

  it("offers a remove control per grant that names the exact tool", async () => {
    const onRevoke = vi.fn();
    await renderDetail(makeWorkflow({ myAlwaysAllow: [SEND, SAVE] }), { onRevoke });
    const remove = container.querySelector<HTMLButtonElement>('[aria-label="Stop always allowing save_issue"]');
    expect(remove).not.toBeNull();
    expect(container.querySelector('[aria-label="Stop always allowing create_comment"]')).not.toBeNull();
    await act(async () => remove!.click());
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith(SAVE);
  });

  it("shows no remove control without a handler", async () => {
    await renderDetail(makeWorkflow({ myAlwaysAllow: [SEND] }));
    expect(container.textContent).toContain("create_comment");
    expect(container.querySelector('[aria-label^="Stop always allowing"]')).toBeNull();
  });

  it("revokes through the api from the Workflows page", async () => {
    const workflow = makeWorkflow({ id: "wf-morning-brief", approved: true, approvedByMe: true, myAlwaysAllow: [SEND] });
    vi.spyOn(bridgeApi, "getWorkflow").mockResolvedValue({ workflow });
    const revoke = vi.spyOn(bridgeApi, "revokeAlwaysAllow").mockResolvedValue({ workflow: { ...workflow, myAlwaysAllow: [] } });
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={noop}/>));
    await settle();
    await act(async () => openRow("Morning brief")!.click());
    await settle();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Stop always allowing create_comment"]')!.click());
    await settle();
    expect(revoke).toHaveBeenCalledWith("wf-morning-brief", SEND);
  });

  it("drops the grant in mock mode and keeps the approval", async () => {
    const { mockWorkflowApi } = await import("../../api");
    const before = (await bridgeApi.getWorkflow("wf-morning-brief")).workflow;
    const after = mockWorkflowApi.revokeAlwaysAllow("wf-morning-brief", SEND).workflow;
    expect(after.myAlwaysAllow ?? []).not.toContain(SEND);
    expect(after.revisionId).toBe(before.revisionId);
    expect(after.approved).toBe(before.approved);
  });
});

describe("Share with team", () => {
  const openMorningBrief = async () => {
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={noop}/>));
    await settle();
    await act(async () => openRow("Morning brief")!.click());
    await settle();
    await openMore();
  };

  it("asks Bridge Cloud nothing and offers no share while Workflows sync is off", async () => {
    vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue({ available: true, syncing: false, collections: [{ collection: "workflow", enabled: false, pending: 0, lastSyncedAt: null }] });
    const owners = vi.spyOn(bridgeApi, "listCloudOwners");
    await openMorningBrief();
    expect(owners).not.toHaveBeenCalled();
    expect(button("Share with team")).toBeUndefined();
  });

  it("offers no share to a person who could not edit what they share", async () => {
    vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue({ available: true, syncing: false, collections: [{ collection: "workflow", enabled: true, pending: 0, lastSyncedAt: null }] });
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [
      { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" },
      { id: "own_team_platform", kind: "team", name: "Platform", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "member" },
    ] });
    await openMorningBrief();
    expect(button("Share with team")).toBeUndefined();
  });

  it("lists only the teams the person can write", () => {
    const acme = { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" };
    const eng = { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", role: "team_admin" };
    const platform = { id: "own_team_platform", kind: "team", name: "Platform", orgId: "org_acme", role: "member" };
    const other = { id: "own_team_other", kind: "team", name: "Other", orgId: "org_other", role: "member" };
    expect(writableTeams([acme, eng, platform, other]).map(team => team.id)).toEqual(["own_team_eng"]);
    // An owner or admin of the organization writes every team in it, and only in it.
    expect(writableTeams([{ ...acme, role: "org_admin" }, eng, platform, other]).map(team => team.id)).toEqual(["own_team_eng", "own_team_platform"]);
    expect(writableTeams([{ ...acme, role: "org_owner" }, platform]).map(team => team.id)).toEqual(["own_team_platform"]);
    expect(writableTeams([{ ...acme, role: "org_admin", orgId: null }, platform])).toEqual([]);
  });

  it("offers no share to a person in no team", async () => {
    vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue({ available: true, syncing: false, collections: [{ collection: "workflow", enabled: true, pending: 0, lastSyncedAt: null }] });
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_org_acme", kind: "org", name: "Acme", role: "org_admin" }] });
    await openMorningBrief();
    expect(button("Share with team")).toBeUndefined();
  });

  it("shares with the chosen team and says the person's workflow is unchanged", async () => {
    inTeams();
    const share = vi.spyOn(bridgeApi, "shareWorkflow").mockResolvedValue({ workflowId: "wf-shared-1", teamOwnerId: "own_team_platform", teamName: "Platform" });
    await openMorningBrief();
    await act(async () => button("Share with team")!.click());
    await settle();
    const dialog = document.querySelector('[aria-label="Share workflow with team"]')!;
    expect(dialog.textContent).toContain("Morning brief");
    // Teams only: the organization is not a choice.
    const choices = [...dialog.querySelectorAll('[role="radio"]')].map(choice => choice.textContent);
    expect(choices).toHaveLength(2);
    expect(choices.join(" ")).not.toMatch(/^Acme/);
    await act(async () => ([...dialog.querySelectorAll<HTMLElement>('[role="radio"]')].find(choice => choice.textContent?.includes("Platform"))!).click());
    await settle();
    const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent?.trim() === "Share with team")!;
    await act(async () => confirm.click());
    await settle();
    expect(share).toHaveBeenCalledWith("wf-morning-brief", "own_team_platform");
    expect(document.querySelector('[aria-label="Share workflow with team"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Shared with Platform. Your own workflow is unchanged.");
  });

  it("keeps the dialog open with a plain sentence when a team admin must approve", async () => {
    inTeams();
    vi.spyOn(bridgeApi, "shareWorkflow").mockRejectedValue(new Error("approval_required"));
    await openMorningBrief();
    await act(async () => button("Share with team")!.click());
    await settle();
    const dialog = document.querySelector('[aria-label="Share workflow with team"]')!;
    const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent?.trim() === "Share with team")!;
    await act(async () => confirm.click());
    await settle();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Sharing with this team requires a team admin.");
    expect(document.querySelector('[aria-label="Share workflow with team"]')).not.toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("maps every sharing refusal to a plain sentence", () => {
    expect(shareErrorText(new Error("approval_required"))).toBe("Sharing with this team requires a team admin.");
    expect(shareErrorText("cloud refused: role_required")).toBe("You do not have permission to share workflows with this team.");
    expect(shareErrorText(new Error("source_changed"))).toBe("The workflow changed in Bridge Cloud. Sync Workflows and try sharing again.");
    expect(shareErrorText(new Error("policy_collections_allowed"))).toBe("Your organization does not allow sharing workflows.");
    expect(shareErrorText(new Error("policy_personal_sync"))).toBe("Your organization turned off personal sync for this account.");
    expect(shareErrorText(new Error("record_not_found"))).toBe("That workflow or team could not be found in Bridge Cloud.");
    expect(shareErrorText(new Error("not_found"))).toBe("That workflow or team could not be found in Bridge Cloud.");
    // The sentences core writes pass through as they are.
    expect(shareErrorText(new Error("Workflow \"Fix bugs\" cannot be shared: it is tied to a local project.")))
      .toBe("Workflow \"Fix bugs\" cannot be shared: it is tied to a local project.");
    expect(shareErrorText(new Error("Sharing with this team requires a team admin."))).toBe("Sharing with this team requires a team admin.");
    expect(shareErrorText(undefined)).toBe("Couldn't share this workflow with the team.");
  });

  it("refuses a project-bound workflow in mock mode with core's sentence", async () => {
    vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue({ available: true, syncing: false, collections: [{ collection: "workflow", enabled: true, pending: 0, lastSyncedAt: null }] });
    await expect(bridgeApi.shareWorkflow("wf-slack-fixes", "own_team_eng")).rejects.toThrow();
  });
});

describe("membership failure", () => {
  const run: WorkflowRun = {
    id: "run-1", workflowId: "wf-1", revisionId: "rev-1", triggerKind: "schedule", missedSlots: 0, dryRun: false, status: "failed",
    failureCode: "membership_unconfirmed", summary: "Bridge could not reach Bridge Cloud.", sessionId: null, quotaUnknown: false,
    costMicrousd: null, tokens: null, unread: false, scheduledFor: null, startedAt: null, finishedAt: "2026-11-02T09:00:00Z", createdAt: "2026-11-02T09:00:00Z",
  };

  it("says in plain words that the membership could not be confirmed", async () => {
    await act(async () => root.render(<WorkflowRunView workflow={makeWorkflow({ owner: ENGINEERING, readOnly: true })} run={run} onContinue={noop}/>));
    await settle();
    expect(container.textContent).toContain("You're no longer a member of Engineering, or Bridge couldn't confirm it. Sign in and try again.");
    expect(container.textContent).toContain("Bridge could not reach Bridge Cloud.");
    expect(container.textContent).not.toContain("membership_unconfirmed");
  });

  it("names the team even without a name, and leaves other failures alone", async () => {
    expect(membershipFailureText(null)).toBe("You're no longer a member of the team, or Bridge couldn't confirm it. Sign in and try again.");
    await act(async () => root.render(<WorkflowRunView workflow={makeWorkflow()} run={{ ...run, failureCode: "budget_exceeded", summary: "Ran out of budget." }} onContinue={noop}/>));
    await settle();
    expect(container.textContent).toContain("Ran out of budget.");
    expect(container.textContent).not.toContain("no longer a member");
  });
});

describe("the open run's workflow was deleted", () => {
  const queued: WorkflowRun = {
    id: "run-removed", workflowId: "wf-team-standup", revisionId: "rev-1", triggerKind: "manual", missedSlots: 0, dryRun: false, status: "queued",
    failureCode: null, summary: null, sessionId: null, quotaUnknown: false,
    costMicrousd: null, tokens: null, unread: false, scheduledFor: null, startedAt: null, finishedAt: null, createdAt: "2026-11-02T09:00:00Z",
  };
  const failed: WorkflowRun = {
    ...queued, status: "failed", failureCode: "membership_unconfirmed", finishedAt: "2026-11-02T09:00:01Z",
    summary: "You are no longer a member of Engineering, so this workflow no longer runs here.",
  };

  it("keeps the failed run readable, says the workflow left this Mac, and offers nothing to act on", async () => {
    let runChanged: (payload: { run: WorkflowRun }) => void = noop;
    let workflowsChanged: (payload: { workflowId: string }) => void = noop;
    vi.spyOn(bridgeApi, "onWorkflowRunChanged").mockImplementation(async handler => { runChanged = handler; return noop; });
    vi.spyOn(bridgeApi, "onWorkflowsChanged").mockImplementation(async handler => { workflowsChanged = handler; return noop; });
    const runs = vi.spyOn(bridgeApi, "listWorkflowRuns").mockResolvedValue({ runs: [queued] });
    await act(async () => root.render(<WorkflowsScreen projects={[]} onContinueInChat={noop} focusRun={{ workflowId: "wf-team-standup", runId: "run-removed" }}/>));
    await settle();
    expect(container.textContent).toContain("Waiting for a free slot");
    expect(button("Stop")).toBeDefined();

    // The run is settled, and a moment later the copy is gone with it.
    const { workflows } = await bridgeApi.listWorkflows();
    vi.spyOn(bridgeApi, "listWorkflows").mockResolvedValue({ workflows: workflows.filter(row => row.id !== "wf-team-standup") });
    vi.spyOn(bridgeApi, "getWorkflow").mockRejectedValue(new Error("workflow wf-team-standup does not exist"));
    runs.mockResolvedValue({ runs: [] });
    await act(async () => runChanged({ run: failed }));
    await settle();
    await act(async () => workflowsChanged({ workflowId: "wf-team-standup" }));
    await settle();

    expect(container.textContent).toContain("You're no longer a member of Engineering, or Bridge couldn't confirm it.");
    expect(container.textContent).toContain("You are no longer a member of Engineering, so this workflow no longer runs here.");
    expect(container.textContent).toContain("This workflow is no longer on this Mac");
    expect(container.textContent).not.toContain("Waiting for a free slot");
    expect(button("Stop")).toBeUndefined();
    expect(button("Continue in chat")).toBeUndefined();

    // Back goes to the list, which no longer has it.
    await act(async () => buttons().find(candidate => candidate.textContent?.includes("Team standup notes"))!.click());
    await settle();
    expect(container.textContent).not.toContain("Team · Engineering");
    expect(container.textContent).toContain("That workflow is no longer on this Mac.");
  });
});
