// Bridge Cloud sync outside the desktop app (the dev server, component tests):
// five collections, three devices, and switches that stick. Sync is available
// only while the mock account is signed in.
import { mockAccountStatus } from "./accountMock";
import type { CloudOwner, CloudOwners, DraftOrgPlaybookParams, MyPlaybooks, Playbook, PlaybookDraft, PlaybookDrafts, ProposePlaybookParams, ResolvePlaybookDraftParams, ResolvePlaybookDraftResult, ShareTasteRuleResult, SyncDevice, SyncDevices, SyncManagedNotice, SyncStatus, SyncTelemetry, UsageDraftOrgPlaybookResult } from "./protocol/generated/protocol";

const signedOut = () => mockAccountStatus().state !== "signed_in";
const UNAVAILABLE = "Sign in to Bridge to sync.";

const COLLECTIONS = ["memory", "notes", "settings", "taste_rule", "workflow"];

function freshDevices(): SyncDevice[] {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  return [
    { id: "device_this", name: "MacBook Pro", platform: "macos", lastSeenAt: ago(60_000), current: true },
    { id: "device_studio", name: "Mac Studio", platform: "macos", lastSeenAt: ago(3 * 3_600_000), current: false },
    { id: "device_mini", name: "Mac mini", platform: "macos", lastSeenAt: ago(2 * 86_400_000), current: false },
  ];
}

function freshOwners(): CloudOwner[] {
  return [
    { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "org_admin" },
    { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "team_admin" },
    { id: "own_team_platform", kind: "team", name: "Platform", orgId: "org_acme", parentOwnerId: "own_team_eng", role: "member" },
  ];
}

let enabled = new Set<string>();
let devices = freshDevices();
let owners = freshOwners();
// No company manages the mock account unless a test or demo says so.
let managed: SyncManagedNotice | undefined;
// What the managing company records of the mock account's agent work.
let telemetry: SyncTelemetry | undefined;
const listeners = new Set<() => void>();

function changed() {
  listeners.forEach(listener => listener());
}

export function mockSyncStatus(): SyncStatus {
  if (mockAccountStatus().state !== "signed_in") {
    return { available: false, collections: [], syncing: false, reason: UNAVAILABLE };
  }
  return {
    available: true,
    syncing: false,
    ...(managed ? { managed: { ...managed } } : {}),
    ...(telemetry ? { telemetry: { ...telemetry } } : {}),
    collections: COLLECTIONS.map(collection => ({
      collection,
      enabled: enabled.has(collection),
      pending: 0,
      lastSyncedAt: enabled.has(collection) ? new Date().toISOString() : null,
    })),
  };
}

export function mockSetSyncCollection(collection: string, on: boolean): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  if (on) enabled.add(collection); else enabled.delete(collection);
  changed();
  return mockSyncStatus();
}

/** Mark the mock account as managed by `organizationName`, or not. */
export function mockSetManaged(organizationName: string | null): void {
  managed = organizationName ? { organizationName, acknowledged: false } : undefined;
  changed();
}

/** Say what the managing company records, or nothing. A rise asks to be read. */
export function mockSetTelemetry(next: Omit<SyncTelemetry, "noticePending"> | null): void {
  telemetry = next ? { ...next, noticePending: next.level > (telemetry && !telemetry.noticePending ? telemetry.level : 0) } : undefined;
  changed();
}

export function mockAcknowledgeTelemetryNotice(): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  if (telemetry?.noticePending) {
    telemetry = { ...telemetry, noticePending: false };
    changed();
  }
  return mockSyncStatus();
}

export function mockAcknowledgeManagedNotice(): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  if (managed && !managed.acknowledged) {
    managed = { ...managed, acknowledged: true };
    changed();
  }
  return mockSyncStatus();
}

export function mockListSyncDevices(): SyncDevices {
  if (signedOut()) throw UNAVAILABLE;
  return { devices: devices.map(device => ({ ...device })) };
}

export function mockRevokeSyncDevice(deviceId: string): SyncDevices {
  if (signedOut()) throw UNAVAILABLE;
  if (devices.some(device => device.id === deviceId && device.current)) {
    throw "This Mac cannot be removed from itself. Sign out instead.";
  }
  devices = devices.filter(device => device.id !== deviceId);
  changed();
  return mockListSyncDevices();
}

export function mockDeleteCloudData(): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  enabled = new Set();
  changed();
  return mockSyncStatus();
}

export function mockListCloudOwners(): CloudOwners {
  if (signedOut()) throw UNAVAILABLE;
  return { owners: owners.map(owner => ({ ...owner })) };
}

export function mockLeaveCloudOwner(ownerId: string): CloudOwners {
  if (signedOut()) throw UNAVAILABLE;
  const target = owners.find(owner => owner.id === ownerId);
  if (!target) throw "You are not a member of that organization or team.";
  if (target.kind === "org") {
    owners = owners.filter(owner => owner.id !== ownerId && owner.orgId !== target.orgId);
  } else {
    owners = owners.filter(owner => owner.id !== ownerId);
  }
  changed();
  return mockListCloudOwners();
}

export function mockShareTasteRule(recordId: string, teamOwnerId: string): ShareTasteRuleResult {
  if (signedOut()) throw UNAVAILABLE;
  const team = owners.find(owner => owner.id === teamOwnerId && owner.kind === "team");
  if (!team) throw "Choose a team you belong to before sharing.";
  changed();
  return { recordId: `shared_${recordId}`, teamOwnerId: team.id, teamName: team.name };
}

let proposals: Playbook[] = [];
let drafts: PlaybookDraft[] = [];

/** The browser preview's proposals (#1440): kept in memory, decided by nobody. */
export function mockProposePlaybook(params: ProposePlaybookParams): Playbook {
  if (signedOut()) throw UNAVAILABLE;
  const target = owners.find(owner => owner.id === params.targetOwnerId && (owner.kind === "team" || owner.kind === "org"));
  if (!target) throw "You can propose only to a team you belong to, or to your organization.";
  const playbook: Playbook = {
    playbookId: `pb_mock_${proposals.length + 1}`, kind: "rule", status: "candidate", targetOwnerId: target.id, targetKind: target.kind,
    title: params.title.trim(), text: params.text.trim(), ruleKind: params.ruleKind ?? "code_prefer", pathGlobs: params.pathGlobs ?? [],
    required: false, reason: params.reason ?? null, createdAt: new Date().toISOString(),
  };
  proposals = [playbook, ...proposals];
  return playbook;
}

export function mockListMyPlaybooks(): MyPlaybooks {
  if (signedOut()) throw UNAVAILABLE;
  return { proposals, active: [], maxOpenProposals: 5 };
}

/** An agent's draft in mock mode: a candidate for the console, as the real run posts it. */
export function mockDraftOrgPlaybook(params: DraftOrgPlaybookParams): UsageDraftOrgPlaybookResult {
  if (signedOut()) return { status: "unavailable", detail: "Sign in to Bridge to draft a playbook for your team." };
  const target = owners.find(owner => owner.id === params.targetOwnerId);
  if (!target) return { status: "unavailable", detail: "You cannot draft a playbook for that team in this organization." };
  return {
    status: "ready",
    playbook: {
      playbookId: "pbk_mock_agent", kind: "rule", status: "candidate", targetOwnerId: target.id, targetKind: target.kind,
      title: "Read tool errors before retrying", text: "When a tool call fails, read its error and fix the cause before calling it again.",
      ruleKind: "code_prefer", pathGlobs: [], required: false, reason: "One tool failed in most closed sessions.", createdAt: new Date().toISOString(),
    },
  };
}

export function mockListPlaybookDrafts(): PlaybookDrafts {
  return { drafts };
}

export function mockResolvePlaybookDraft(params: ResolvePlaybookDraftParams): ResolvePlaybookDraftResult {
  const draft = drafts.find(item => item.draftId === params.draftId);
  if (!draft) throw "That draft is gone: it was sent or discarded already.";
  let proposed: Playbook | null = null;
  if (params.action === "send") {
    const target = params.targetOwnerId ?? draft.targetOwnerId;
    if (!target) throw "Choose the team to send this to.";
    proposed = mockProposePlaybook({ orgId: draft.orgId, targetOwnerId: target, title: draft.title, text: draft.text, ruleKind: draft.ruleKind, reason: draft.reason });
  }
  drafts = drafts.filter(item => item.draftId !== params.draftId);
  return { drafts, proposed };
}

export function onMockSyncChanged(handler: () => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}
