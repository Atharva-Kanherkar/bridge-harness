import { describe, expect, it, vi } from "vitest";
import { bridgeApi, parseMockLoad } from "./api";
import { asWireKind } from "./transcript/wire";
import { readWireKind } from "./transcript/wire";

describe("SQLite-shaped mock observability", () => {
  it("keeps completion contracts private by default and preserves waiver evidence", async () => {
    const planned = await bridgeApi.createCompletionPlan("session-1", ["User flow works"], ["src/App.tsx"], []);
    expect(planned.markdownCommitted).toBe(false);
    expect(planned.totalRequired).toBeGreaterThan(0);
    await expect(bridgeApi.waiveCompletion(planned.attemptId, ["user-journey"], "Browser unavailable")).rejects.toThrow("every unresolved required check");
    const waived = await bridgeApi.waiveCompletion(planned.attemptId, ["scrutiny", "user-journey"], "Browser unavailable");
    expect(waived.verdict).toBe("waived");
    expect(waived.waiverReason).toBe("Browser unavailable");
  });

  it("lets skills contribute verifier instructions without hiding missing tools", async () => {
    await bridgeApi.registerVerifierManifest("skill:review-checkpoint", { id:"browser-journey",kind:"user_testing",triggers:["frontend"],requiredCapabilities:["browser","network_inspection"],differentModelFamily:true,checks:["exercise user journey"],evidenceRequired:["trace"] });
    const [blocked] = await bridgeApi.verifierCandidates(["frontend"], ["browser"]);
    expect(blocked.eligible).toBe(false);
    expect(blocked.exclusionReasons[0]).toContain("network_inspection");
  });

  it("round-trips workspace learning-router preferences", async () => {
    const defaults = await bridgeApi.routerPreferences("demo-1");
    expect(defaults).toMatchObject({ mode: "shadow", minimumPassBps: 6500 });
    const saved = await bridgeApi.updateRouterPreferences("demo-1", {
      ...defaults,
      pinnedHarness: "claude",
      excludedModels: ["opus"],
    });
    expect(saved.pinnedHarness).toBe("claude");
    expect((await bridgeApi.routerPreferences("demo-1")).excludedModels).toEqual(["opus"]);
  });

  it("routes browser task classes through the documented exception order", async () => {
    const base = { structuredApiAvailable: false, needsUserAuth: false, needsIsolation: false, needsParallelism: false, needsGeoOrProxy: false, unattended: false, domControlAvailable: true, remoteProviderConfigured: false, taskClass: null };
    expect((await bridgeApi.routeBrowser({ ...base, structuredApiAvailable: true, needsUserAuth: true })).route).toBe("mcp_api");
    expect((await bridgeApi.routeBrowser({ ...base, needsUserAuth: true })).route).toBe("attached_tab");
    expect((await bridgeApi.routeBrowser({ ...base, needsUserAuth: true, unattended: true })).route).toBe("remote_browser");
    expect((await bridgeApi.routeBrowser({ ...base, needsIsolation: true })).route).toBe("local_headless");
    expect((await bridgeApi.routeBrowser({ ...base, domControlAvailable: false })).route).toBe("computer_use");
  });

  it("applies model changes to orchestrator chats and rejects active-turn switches", async () => {
    const created = await bridgeApi.createWorkspaceSession("demo-1", true);
    const orchestrator = [...created.sessions].reverse().find(session => session.workspaceId === "demo-1" && session.kind === "orchestrator")!;
    expect(orchestrator.cwd).toMatch(/^\/tmp\/bridge\/worktrees\//);
    const changed = await bridgeApi.updateChatModel(orchestrator.id, "claude", "opus");
    expect(changed.sessions.find(session => session.id === orchestrator.id)).toMatchObject({ harness: "claude", model: "opus", status: "idle", providerSessionId: null, restorationMode: "fresh" });

    await expect(bridgeApi.updateChatModel("session-1", "claude", "opus")).rejects.toThrow("current response");
  });

  it("creates a direct workspace chat with its selected harness and model", async () => {
    const created = await bridgeApi.createWorkspaceSession("demo-1", false, "direct", "claude", "opus");
    const direct = created.sessions[created.sessions.length - 1];
    expect(direct).toMatchObject({ workspaceId: "demo-1", kind: "direct", label: "Chat", harness: "claude", model: "opus" });
  });

  it("persists catalog-derived model setup as immutable versions", async () => {
    const recommended = await bridgeApi.recommendedModelProfiles();
    expect(recommended).toHaveLength(9);
    const first = await bridgeApi.saveModelProfiles(recommended);
    expect(first).toMatchObject({ complete: true, activeVersion: 1 });
    expect(first.profiles.find(profile => profile.purpose === "reviewer")?.canonicalRole).toBe("verification");
    const reset = await bridgeApi.resetModelProfiles();
    expect(reset.activeVersion).toBe(2);
  });

  it("forks a session branch into an independent session without touching the parent", async () => {
    const before = await bridgeApi.sessionForest("session-1");
    const created = await bridgeApi.forkSession("session-1", "entry-5a", "Alternate path", null, null, "shared");
    expect(created.fidelity).toBe("projected_at_boundary");
    expect(created.sessionId).not.toBe("session-1");
    expect(created.snapshot.head?.activeEntryId).toBe("entry-5a");
    expect(created.snapshot.head?.restorationMode).toBe("checkpoint_restored");
    expect(created.snapshot.entries.map(entry => entry.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(created.snapshot.entries.every(entry => entry.sessionId === created.sessionId)).toBe(true);
    expect(created.snapshot.entries.every(entry => entry.providerEventId === null)).toBe(true);
    const fork = created.state.sessions.find(session => session.id === created.sessionId)!;
    // Independent means top-level: the fork keeps the agent-tree fields the
    // source had (so it can still delegate, be reclaimed, and be archived on
    // its own) and records where it came from in the fork fields.
    expect(fork).toMatchObject({ parentSessionId: null, depth: 0, forkParentSessionId: "session-1", forkParentEntryId: "entry-5a", label: "Alternate path", restorationMode: "checkpoint_restored", continuationFidelity: "projected_at_boundary", status: "idle", providerSessionId: null, activeTurnId: null });
    // The parent forest is untouched by the fork.
    const parent = await bridgeApi.sessionForest("session-1");
    expect(parent.entries).toEqual(before.entries);
    expect(parent.head).toEqual(before.head);
    await expect(bridgeApi.forkSession("session-1", "missing-entry", null, null, null, "shared")).rejects.toThrow("not in this session");
    await expect(bridgeApi.forkSession("session-1w", "entry-1", null, null, null, "shared")).rejects.toThrow("Worker sessions cannot be forked");
  });

  it("uses one learning runner and reports duplicate triggers as no-ops", async () => {
    const first = await bridgeApi.runLearning("manual", "w");
    expect(first).toMatchObject({ status: "noop", duplicate: false });
    expect(first.report?.recommendationOnly).toBe(true);
    const duplicate = await bridgeApi.runLearning("in_app", "w");
    expect(duplicate.id).toBe(first.id);
    expect(duplicate.duplicate).toBe(true);
  });

  it("replays forks, compaction, queue conflict, restoration and conversation-only rewind", async () => {
    const initial = await bridgeApi.sessionForest("session-1");
    expect(initial.leaves.map(entry => entry.id)).toEqual(["entry-5a", initial.entries.at(-1)!.id]);
    expect(initial.head?.activeEntryId).toBe(initial.entries.at(-1)!.id);
    expect(initial.entries.some(entry => entry.kind === "compaction")).toBe(true);
    expect(initial.head?.restorationMode).toBe("hot");
    expect(initial.workerQueue[0].request.reason).toBe("owned_path_conflict");
    expect(initial.workerRuntimes.some(worker => String(worker.lastResult?.summary ?? "").startsWith("All 42 auth tests pass"))).toBe(true);
    // The demo's typed result carries the `{command, status}` test shape the
    // real envelope uses, so the card's test band renders in mock mode too.
    expect(initial.workerRuntimes.some(worker => Array.isArray(worker.lastResult?.tests) && (worker.lastResult!.tests as unknown[]).every(test => typeof test === "object"))).toBe(true);

    const entryCount = initial.entries.length;
    const rewound = await bridgeApi.activateSessionEntry("session-1", "entry-5a");
    expect(rewound.head?.activeEntryId).toBe("entry-5a");
    expect(rewound.entries).toHaveLength(entryCount);
    expect(rewound.reasons[0].body).toContain("files were not changed");

    await bridgeApi.compactSession("session-1");
    const compacted = await bridgeApi.sessionForest("session-1");
    expect(compacted.entries.filter(entry => entry.kind === "compaction")).toHaveLength(2);
    expect(compacted.head?.latestCheckpointEntryId).toMatch(/^checkpoint-/);
  });

  it("keeps prompt-studio mutations deterministic and previews honest in browser mode", async () => {
    const target = "worker:research" as const;
    const stack = await bridgeApi.promptStack(target);
    expect(stack).toMatchObject({ target, depth: 0 });
    expect(stack.sections.map(section => section.id)).toEqual(["worker_contract", "additional_guidance"]);
    expect(stack.sections[1].effectiveText).toBe("");
    expect(stack.sections[0]).toMatchObject({ state: { state: "default" }, effectiveText: stack.sections[0].defaultText });

    const saved = await bridgeApi.savePromptSection(target, "worker_contract", "Research only, no edits.");
    expect(saved.revision.operation).toBe("override");
    expect(saved.revision.state).toEqual({ state: "overridden", text: "Research only, no edits." });
    expect(saved.stack.sections[0].effectiveText).toBe("Research only, no edits.");

    // Byte accounting is UTF-8, not JS string length.
    const multibyte = await bridgeApi.savePromptSection(target, "worker_contract", "café ✓");
    expect(multibyte.stack.sections[0].bytes).toBe(new TextEncoder().encode("café ✓").length);
    await bridgeApi.restorePromptRevision(target, "worker_contract", saved.revision.id);

    // Re-saving appends; history is never rewritten.
    const again = await bridgeApi.savePromptSection(target, "worker_contract", "Research only, no edits.");
    expect(again.revision.id).toBeGreaterThan(saved.revision.id);

    // Invalid depth is rejected before any mutation lands.
    const beforeFailedDepth = (await bridgeApi.promptStack(target)).sections[0].revisions.length;
    await expect(bridgeApi.savePromptSection(target, "worker_contract", "must not land", 5)).rejects.toThrow("outside the supported range");
    await expect(bridgeApi.resetPromptSection(target, "worker_contract", -1)).rejects.toThrow("outside the supported range");
    expect((await bridgeApi.promptStack(target)).sections[0].revisions).toHaveLength(beforeFailedDepth);

    // Restoring a foreign revision is refused without side effects.
    await expect(bridgeApi.restorePromptRevision(target, "bridge_role", saved.revision.id)).rejects.toThrow("does not belong");

    const restored = await bridgeApi.restorePromptRevision(target, "worker_contract", saved.revision.id);
    expect(restored.revision.operation).toBe("restore");
    expect(restored.revision.restoredFromRevisionId).toBe(saved.revision.id);

    const reset = await bridgeApi.resetPromptSection(target, "worker_contract");
    expect(reset.revision.operation).toBe("reset");
    expect(reset.stack.sections[0]).toMatchObject({ state: { state: "default" } });

    const preview = await bridgeApi.previewCompiledPrompt(target);
    expect(preview.stablePrefix.startsWith('<bridge-stable-prompt schema="1">')).toBe(true);
    expect(preview.stablePrefix).toContain('"role":"worker:research"');
    expect(preview.variableSuffix).toBe('<bridge-variable-context>\n{"sections":[]}\n</bridge-variable-context>');
    expect(preview.prefixBytes).toBe(new TextEncoder().encode(preview.stablePrefix).length);
    expect(preview.prefixTokenEstimate).toBe(Math.ceil(preview.prefixBytes / 4));
    // The hash is a real SHA-256 digest of the exact envelope bytes.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(preview.stablePrefix));
    const expectedHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    expect(preview.prefixHash).toBe(expectedHash);
    expect(preview.prefixId).toBe(`bridge-prompt-v1-${expectedHash.slice(0, 16)}`);
    for (const layer of preview.providerLayers) {
      expect(layer.layer).toBe("provider_base");
      expect(layer.source).toBe("unavailable");
      expect(layer.bytes).toBeNull();
      expect(layer.detail!.length).toBeGreaterThan(0);
    }
    // An edited section changes the exact envelope bytes and its hash.
    await bridgeApi.savePromptSection(target, "worker_contract", "Rewritten contract.");
    const edited = await bridgeApi.previewCompiledPrompt(target);
    expect(edited.stablePrefix).not.toBe(preview.stablePrefix);
    expect(edited.stablePrefix).toContain("Rewritten contract.");
    expect(edited.prefixHash).not.toBe(preview.prefixHash);
  });

  it("keeps settings-wide resets from erasing prompt-section history in browser mode", async () => {
    const target = "worker:planning" as const;
    const saved = await bridgeApi.savePromptSection(target, "worker_contract", "Temporary plan contract.");
    await bridgeApi.resetAllConfig();
    const after = (await bridgeApi.promptStack(target)).sections[0];
    expect(after.state).toEqual({ state: "default" });
    const resetEntry = after.revisions.find(revision => revision.operation === "reset" && revision.id > saved.revision.id);
    expect(resetEntry).toBeDefined();
  });
});

describe("mock adapter capability honesty", () => {
  it("advertises Claude file_changes in browser mode, matching the production descriptor", async () => {
    // Claude's adapter normalizes Edit/Write/MultiEdit/NotebookEdit into
    // file_change.* events, so production advertises file_changes. If the mock
    // omits it, capability-driven UI and component tests keep reporting Claude
    // dishonestly in browser mode — the exact drift this test guards.
    const health = await bridgeApi.health();
    const claude = health.adapters.find(adapter => adapter.id === "claude")!;
    expect(claude.capabilities).toContain("file_changes");
    // Every built-in file-editing adapter advertises it; none should silently drop it.
    for (const id of ["claude", "codex", "cursor", "opencode"]) {
      const adapter = health.adapters.find(item => item.id === id);
      if (adapter) expect(adapter.capabilities, `${id} file_changes`).toContain("file_changes");
    }
  });
});

describe("the Work board", () => {
  it("shows an honest empty browser preview, without fabricated activity or local facts", async () => {
    const board = await bridgeApi.workBoard();
    expect(board.facts).toEqual([]);
    expect(board.tasks).toEqual([]);
    expect(board.latestRun).toBeNull();
    expect(board.sources).toEqual([]);
  });

  it("hands back independent settings and stamps each cache read", async () => {
    const first = await bridgeApi.workBoard();
    first.settings.enabledConnectorInstances.push("invented");
    const second = await bridgeApi.workBoard();
    expect(second.settings.enabledConnectorInstances).not.toContain("invented");
    expect(Number.isFinite(Date.parse(second.generatedAt))).toBe(true);
  });
});

describe("suggested-task actions", () => {
  const taskId = "task-v1:slack-work-1";

  it("performs no connector write or provider turn", async () => {
    // The claim step 4 deferred here, where it can actually be made: a spy over the whole
    // api surface. Marking a task done must not close the thread it came from.
    const outward = ["sendTurn", "startChat", "startSession", "createWorkspaceSession", "resolveApproval", "interruptTurn", "refreshWorkspaceBase", "workspaceBaseDivergence"] as const;
    const spies = outward.map(name => vi.spyOn(bridgeApi, name));
    try {
      await bridgeApi.workTaskAction(taskId, "done");
      await bridgeApi.workTaskPin(taskId, true);
      await bridgeApi.workTaskPrepareSession(taskId, "codex", null);
      for (const spy of spies) {
        expect(spy, `${spy.getMockName()} must not be called by a task action`).not.toHaveBeenCalled();
      }
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it("prepares a draft and returns no turn id", async () => {
    // The absence is the contract: a field naming a dispatched turn would mean this call
    // had already spoken to a model on the user's behalf.
    const prepared = await bridgeApi.workTaskPrepareSession(taskId, "codex", null);
    expect(prepared.sessionId).toBeTruthy();
    expect(prepared.draft).toContain("slack.message");
    expect(Object.keys(prepared)).toEqual(expect.arrayContaining(["sessionId", "title", "draft"]));
    expect(Object.keys(prepared)).not.toContain("turnId");
  });

  it("refuses a task that is not on the board rather than inventing one", async () => {
    await expect(bridgeApi.workTaskAction("v1:nope", "done")).rejects.toThrow("Task not found");
    await expect(bridgeApi.workTaskPrepareSession("v1:nope", "codex", null)).rejects.toThrow("Task not found");
  });

  it("carries a task's untrusted text into the draft as text", async () => {
    const prepared = await bridgeApi.workTaskPrepareSession(taskId, "codex", null);
    expect(prepared.draft).toContain("Priya is blocked on the migration flag you own");
    for (const framing of ["You must", "Your task is", "```"]) {
      expect(prepared.draft).not.toContain(framing);
    }
  });

  it("recalls only the requested session in the mock forest", async () => {
    const isolated = await bridgeApi.searchSessionEntries("session-1", "isolated workers");
    expect(isolated.hits.some(hit => hit.snippet.toLowerCase().includes("isolated"))).toBe(true);
    const other = await bridgeApi.searchSessionEntries("session-other", "isolated workers");
    expect(other.hits).toEqual([]);
    await expect(bridgeApi.searchSessionEntries("  ", "hello")).rejects.toThrow("session id");
  });

  it("saves account pins only under account:local and lists by scope", async () => {
    const saved = await bridgeApi.saveMemoryRecord("I prefer Conventional Commits");
    expect(saved.scopeKey).toBe("account:local");
    expect(saved.provenance).toBe("user_explicit");
    const listed = await bridgeApi.listMemoryRecords("account:local");
    expect(listed.records.some(record => record.id === saved.id)).toBe(true);
    expect((await bridgeApi.listMemoryRecords("workspace:other")).records).toEqual([]);
    await expect(bridgeApi.listMemoryRecords("  ")).rejects.toThrow("scope");
    const forgotten = await bridgeApi.deleteMemoryRecord(saved.id);
    expect(forgotten.status).toBe("deleted");
    expect((await bridgeApi.listMemoryRecords("account:local")).records.some(record => record.id === saved.id)).toBe(false);
  });

  it("pages the mock review queue with a true total and decides proposals in bulk", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    do {
      const page = await bridgeApi.listMemoryRecords("account:local", "proposed", cursor ? { cursor } : {});
      expect(page.total).toBeGreaterThan(50);
      sizes.push(page.records.length);
      seen.push(...page.records.map(record => record.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(sizes[0]).toBe(50);
    expect(new Set(seen).size).toBe(seen.length);
    await expect(bridgeApi.listMemoryRecords("account:local", "proposed", { limit: 51 })).rejects.toThrow("1 to 50");
    await expect(bridgeApi.listMemoryRecords("account:local", "proposed", { cursor: "nope" })).rejects.toThrow("cursor");

    const [first, second] = seen;
    const decided = await bridgeApi.reviewMemoryRecords([first], [second, "missing"]);
    expect(decided.approved).toEqual([first]);
    expect(decided.rejected).toEqual([second]);
    expect(decided.refused.map(refusal => refusal.id)).toEqual(["missing"]);
    const again = await bridgeApi.reviewMemoryRecords([first], []);
    expect(again.refused[0].reason).toContain("already active");
    await expect(bridgeApi.reviewMemoryRecords(["x"], ["x"])).rejects.toThrow("approved and rejected");
  });
});

describe("Context breakdown (issue #245)", () => {
  it("serves a capped, source-labelled breakdown that keeps unavailability honest", async () => {
    const breakdown = await bridgeApi.contextBreakdown("session-1");
    expect(breakdown.sessionId).toBe("session-1");
    const origins = new Set(breakdown.segments.map(segment => segment.origin));
    expect(origins).toEqual(new Set(["conversation", "promptCompilation", "adapterInventory"]));
    for (const segment of breakdown.segments) {
      if (segment.state === "unavailable") {
        expect(segment.reason?.length ?? 0).toBeGreaterThan(0);
        expect(segment.tokens ?? segment.bytes ?? segment.itemCount).toBeUndefined();
      }
    }
    expect(breakdown.totals.unavailableSources).toBeGreaterThan(0);
    expect(breakdown.totals.tokens ?? 0).toBeGreaterThan(0);
    expect(breakdown.conversation.contextWindowTokens).toBeGreaterThan(0);
  });

  it("gives the dedicated digest surface the same token as the full result", async () => {
    const breakdown = await bridgeApi.contextBreakdown("session-1");
    expect(await bridgeApi.contextBreakdownDigest("session-1")).toBe(breakdown.digest);
    expect(breakdown.digest.length).toBeGreaterThan(0);
  });
});

describe("browser-mode live agent-event fan-out", () => {
  it("delivers mock turn events to onAgentEvent subscribers until unsubscribed", async () => {
    const seen: string[] = [];
    const off = await bridgeApi.onAgentEvent(event => seen.push(readWireKind(event.kind)));

    const created = await bridgeApi.createChat("claude", "sonnet", "fan-out probe");
    const chat = [...created.sessions].reverse().find(item => item.title === "fan-out probe")!;
    await bridgeApi.startChat(chat.id);
    const outcome = await bridgeApi.submitInput(chat.id, "does the stream reach me?");

    // The aside's whole render path hangs without these: the optimistic
    // pending row reconciles against the live user turn, and the reply is
    // only ever a live frame for a non-selected session.
    expect(outcome.disposition).toBe("startedNewTurn");
    expect(seen).toContain("session.started");
    expect(seen).toContain("message.completed");
    const before = seen.length;

    off();
    await bridgeApi.submitInput(chat.id, "and after unsubscribe?");
    expect(seen.length).toBe(before);
  });

  it("hands each subscriber its own clone, sequence already assigned", async () => {
    const first: import("./types").AgentEvent[] = [];
    const second: import("./types").AgentEvent[] = [];
    const offFirst = await bridgeApi.onAgentEvent(event => first.push(event));
    const offSecond = await bridgeApi.onAgentEvent(event => second.push(event));
    const created = await bridgeApi.createChat("claude", "sonnet", "clone probe");
    const chat = [...created.sessions].reverse().find(item => item.title === "clone probe")!;
    await bridgeApi.startChat(chat.id);
    offFirst();
    offSecond();

    const event = first.find(item => item.sessionId === chat.id)!;
    expect(event.sequence).toBeGreaterThan(0);
    // Mutating one subscriber's copy must not corrupt another's — the same
    // isolation a wire round-trip gives.
    event.kind = asWireKind("tampered");
    const twin = second.find(item => item.sessionId === chat.id)!;
    expect(twin.kind).toBe("session.started");
  });
});

describe("mock Auto run outcome", () => {
  it("proposes a goal-specific plan, rewrites on revision, and completes after approval", async () => {
    const seen: import("./types").AgentEvent[] = [];
    const off = await bridgeApi.onAgentEvent(event => seen.push(event));
    const created = await bridgeApi.createChat("claude", "sonnet", "auto outcome probe", undefined, true);
    const chat = [...created.sessions].reverse().find(item => item.title === "auto outcome probe")!;
    await bridgeApi.submitInput(chat.id, "add invoice CSV export");
    const proposed = seen.filter(event => event.sessionId === chat.id && readWireKind(event.kind) === "auto.plan_proposed");
    expect(proposed).toHaveLength(1);
    const v1Id = String(proposed[0].data.planId);
    expect((proposed[0].data.steps as string[]).some(step => step.includes("add invoice CSV export"))).toBe(true);
    expect(seen.filter(event => event.sessionId === chat.id && readWireKind(event.kind) === "auto.run_completed")).toHaveLength(0);

    const revised = await bridgeApi.reviseAutoPlan(chat.id, v1Id, "include date range filters");
    expect(revised.proposal?.revision).toBe(2);
    expect(revised.proposal?.steps.some(step => step.includes("include date range filters"))).toBe(true);
    const v2Id = revised.proposal!.planId;

    await bridgeApi.approveAutoPlan(chat.id, v2Id);
    // A direct sendTurn after completion does not reopen the run: no second outcome.
    await bridgeApi.sendTurn(chat.id, "one more thing");
    off();
    expect(seen.filter(event => event.sessionId === chat.id && readWireKind(event.kind) === "auto.run_completed")).toHaveLength(1);

    const after = (await bridgeApi.createChat("claude", "sonnet", "auto probe snapshot")).sessions.find(item => item.id === chat.id)!;
    expect(after.autoRunState).toBe("completed");
    expect(after.autoNonInteractive).toBe(true);
    const outcome = seen.find(event => event.sessionId === chat.id && readWireKind(event.kind) === "auto.run_completed")!;
    expect(outcome).toMatchObject({ role: "system", status: "completed", title: "Auto run completed", itemId: `auto-run:mock-run-${v2Id}` });
    expect(outcome.data).toMatchObject({ runId: `mock-run-${v2Id}`, status: "completed", source: "host", planId: v2Id, previousState: "running", error: null });
  });

  it("leaves a normal chat's sessions without an Auto run state", async () => {
    const created = await bridgeApi.createChat("claude", "sonnet", "normal outcome probe");
    const chat = [...created.sessions].reverse().find(item => item.title === "normal outcome probe")!;
    await bridgeApi.startChat(chat.id);
    await bridgeApi.submitInput(chat.id, "hello");
    const after = (await bridgeApi.createChat("claude", "sonnet", "probe two")).sessions.find(item => item.id === chat.id)!;
    expect(after.autoRunState).toBeUndefined();
  });
});

describe("reviews in browser mode", () => {
  it("lists no review jobs and refuses to start, decide or post instead of inventing a result", async () => {
    await expect(bridgeApi.listReviews("w1", 7)).resolves.toEqual({ jobs: [] });
    await expect(bridgeApi.startReview({ workspaceId: "w1", number: 7 })).rejects.toThrow("requires the Bridge desktop app");
    await expect(bridgeApi.getReview("job-1")).rejects.toThrow("No review job job-1");
    await expect(bridgeApi.decideReview("job-1", [{ findingId: "f1", decision: "kept" }])).rejects.toThrow("No review job job-1");
    await expect(bridgeApi.postReview("job-1")).rejects.toThrow("No review job job-1");
    const unlisten = await bridgeApi.onReviewJobUpdated(() => {});
    expect(typeof unlisten).toBe("function");
    unlisten();
  });
});

describe("mock write approvals", () => {
  it("runs a prepared action once and declines a reused approval", async () => {
    const action = { kind: "comment", target: "pullRequest", number: 1, body: "Looks good." } as const;
    const { approvalId } = await bridgeApi.prepareGithubAct("w", action);
    expect(await bridgeApi.executeGithubAct("w", approvalId)).toMatchObject({ executed: true });
    const again = await bridgeApi.executeGithubAct("w", approvalId);
    expect(again.executed).toBe(false);
    expect(again.message).toMatch(/^Declined:/);
  });
});

describe("mock chat commit and push", () => {
  it("refreshes the mock workspace after committing all files", async () => {
    vi.resetModules();
    const { bridgeApi: fresh } = await import("./api");
    const before = await fresh.refreshWorkspaceStats("demo-1");
    expect(before?.dirtyFiles).toBeGreaterThan(0);
    const result = await fresh.commitSessionChanges("session-1", "feat: mock work");
    expect(result.status).toBe("committed");
    expect((await fresh.refreshWorkspaceStats("demo-1"))?.dirtyFiles).toBe(0);
    expect((await fresh.workspaceChanges("demo-1")).files).toHaveLength(0);
  });
  it("reports mock push evidence through the read-only divergence method", async () => {
    vi.resetModules();
    const { bridgeApi: fresh } = await import("./api");
    const prepared = await fresh.preparePushSessionBranch("session-2");
    if (prepared.status !== "prepared") throw new Error("expected a prepared push");
    await fresh.pushSessionBranch("session-2", prepared.approvalId);
    const state = await fresh.workspaceBaseDivergence("session-2", false);
    expect(state.baseRef).toBe(`origin/${state.branch}`);
    expect(state.head).toBe(state.baseCommit);
  });
  it("commits, then pushes once per approval and only for its own chat", async () => {
    expect(await bridgeApi.commitSessionChanges("chat", "  ")).toMatchObject({ status: "refused", reason: "empty_message" });
    const committed = await bridgeApi.commitSessionChanges("chat", "feat: work", ["src/a.ts"]);
    expect(committed).toMatchObject({ status: "committed", filesChanged: 1 });
    const prepared = await bridgeApi.preparePushSessionBranch("chat");
    if (prepared.status !== "prepared" || committed.status !== "committed") throw new Error("expected a prepared push");
    expect(prepared.headSha).toBe(committed.sha);
    expect(prepared.statement).toContain(committed.sha.slice(0, 7));
    expect(await bridgeApi.pushSessionBranch("chat", prepared.approvalId)).toMatchObject({ status: "pushed", setUpstream: true });
    expect(await bridgeApi.pushSessionBranch("chat", prepared.approvalId)).toMatchObject({ status: "refused", reason: "approval_unknown" });
    const foreign = await bridgeApi.preparePushSessionBranch("chat");
    if (foreign.status !== "prepared") throw new Error("expected a prepared push");
    expect(await bridgeApi.pushSessionBranch("other", foreign.approvalId)).toMatchObject({ status: "refused", reason: "approval_wrong_session" });
  });

  it("refuses an approval once its two minutes are up", async () => {
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000_000);
      const prepared = await bridgeApi.preparePushSessionBranch("chat");
      if (prepared.status !== "prepared") throw new Error("expected a prepared push");
      expect(Date.parse(prepared.expiresAt)).toBe(1_120_000);
      now.mockReturnValue(1_120_000);
      expect(await bridgeApi.pushSessionBranch("chat", prepared.approvalId)).toMatchObject({ status: "refused", reason: "approval_expired" });
      expect(await bridgeApi.pushSessionBranch("chat", prepared.approvalId)).toMatchObject({ status: "refused", reason: "approval_unknown" });
    } finally {
      now.mockRestore();
    }
  });
  it("refuses a prepared push if a later commit moved the head", async () => {
    const prepared = await bridgeApi.preparePushSessionBranch("chat");
    if (prepared.status !== "prepared") throw new Error("expected a prepared push");
    await bridgeApi.commitSessionChanges("chat", "feat: move head");
    expect(await bridgeApi.pushSessionBranch("chat", prepared.approvalId)).toMatchObject({ status: "refused", reason: "head_moved" });
  });
});

describe("mock open pull request", () => {
  const prepare = async (sessionId: string, title: string, body: string, draft = false, base?: string) => {
    const prepared = await bridgeApi.prepareOpenPullRequest(sessionId, title, body, draft, base);
    if (prepared.status !== "prepared") throw new Error(`expected a prepared pull request, got ${prepared.reason}`);
    return prepared;
  };

  it("refuses a worker, an unknown chat, a title or a base it cannot open before issuing anything", async () => {
    expect(await bridgeApi.prepareOpenPullRequest("session-1w", "T", "", false)).toMatchObject({ status: "refused", reason: "worker_checkout" });
    expect(await bridgeApi.prepareOpenPullRequest("nobody", "T", "", false)).toMatchObject({ status: "refused", reason: "no_checkout" });
    expect(await bridgeApi.prepareOpenPullRequest("session-1", "   ", "", false)).toMatchObject({ status: "refused", reason: "empty_title" });
    expect(await bridgeApi.prepareOpenPullRequest("session-1", "x".repeat(257), "", false)).toMatchObject({ status: "refused", reason: "title_too_long" });
    expect(await bridgeApi.prepareOpenPullRequest("session-1", "two\nlines", "", false)).toMatchObject({ status: "refused", reason: "invalid_title" });
    expect(await bridgeApi.prepareOpenPullRequest("session-1", "T", "", false, "-x")).toMatchObject({ status: "refused", reason: "invalid_base" });
    expect(await bridgeApi.prepareOpenPullRequest("session-1", "T", "", false, "bad..name")).toMatchObject({ status: "refused", reason: "invalid_base" });
    expect(await bridgeApi.prepareOpenPullRequest("session-1", "T", "", false, "feat/mock-chat")).toMatchObject({ status: "refused", reason: "head_is_base" });
  });

  it("opens once per approval, refuses a changed title or another chat, then answers existing", async () => {
    const prepared = await prepare("session-1", "Add the thing", "Body", true);
    expect(prepared).toMatchObject({ head: "feat/mock-chat", base: "main", draft: true, repository: "example/bridge" });
    expect(prepared.statement).toContain("Open a draft pull request");
    expect(await bridgeApi.openPullRequest("session-1", prepared.approvalId, "Another title", "Body", true, "main"))
      .toMatchObject({ status: "refused", reason: "title_changed" });
    expect(await bridgeApi.openPullRequest("session-1", prepared.approvalId, "Add the thing", "Body", true, "main"))
      .toMatchObject({ status: "refused", reason: "approval_unknown" });
    const foreign = await prepare("session-1", "Add the thing", "Body", true);
    expect(await bridgeApi.openPullRequest("session-2", foreign.approvalId, "Add the thing", "Body", true, "main"))
      .toMatchObject({ status: "refused", reason: "approval_wrong_session" });
    const again = await prepare("session-1", "Add the thing", "Body", true);
    const created = await bridgeApi.openPullRequest("session-1", again.approvalId, "Add the thing", "Body", true, "main");
    if (created.status !== "created") throw new Error("expected a created pull request");
    expect(created.pullRequest).toMatchObject({ title: "Add the thing", isDraft: true, attribution: "bridgeOpened", headBranch: "feat/mock-chat" });
    expect(created).toMatchObject({ readBack: { status: "confirmed", headSha: again.headSha, base: "main" }, recorded: true });
    expect((await bridgeApi.githubSessionPrs("session-1")).pullRequests.map(pr => pr.number)).toContain(created.pullRequest.number);
    expect(await bridgeApi.openPullRequest("session-1", again.approvalId, "Add the thing", "Body", true, "main"))
      .toMatchObject({ status: "refused", reason: "approval_unknown" });
    const second = await prepare("session-1", "Add the thing", "Body", true);
    const existing = await bridgeApi.openPullRequest("session-1", second.approvalId, "Add the thing", "Body", true, "main");
    if (existing.status !== "existing") throw new Error("expected the open pull request to be linked");
    expect(existing.pullRequest).toMatchObject({ number: created.pullRequest.number, attribution: "bridgeOpened" });
  });

  it("refuses a worker before spending the chat's approval", async () => {
    const prepared = await prepare("session-2", "T", "B");
    expect(await bridgeApi.openPullRequest("session-1w", prepared.approvalId, "T", "B", false, "main"))
      .toMatchObject({ status: "refused", reason: "worker_checkout" });
    expect(await bridgeApi.openPullRequest("session-2", prepared.approvalId, "T", "B", false, "main"))
      .toMatchObject({ status: "created" });
  });

  it("refuses another base while one is open, and a head that moved after the approval", async () => {
    const develop = await prepare("session-2", "T", "B", false, "develop");
    const refused = await bridgeApi.openPullRequest("session-2", develop.approvalId, "T", "B", false, "develop");
    if (refused.status !== "refused") throw new Error("expected a refusal");
    expect(refused.reason).toBe("already_open_into_another_base");
    expect(refused.message).toContain("`main`");
    expect(refused.detail).toMatch(/\/pull\/\d+$/);
    const prepared = await prepare("session-2", "T", "B");
    await bridgeApi.commitSessionChanges("session-2", "feat: after the approval");
    expect(await bridgeApi.openPullRequest("session-2", prepared.approvalId, "T", "B", false, "main"))
      .toMatchObject({ status: "refused", reason: "head_moved" });
  });

  it("answers unconfirmed, openedDiffers, openedUnconfirmed and openedElsewhere when the mock URL asks", async () => {
    // A fresh mock each time: session-1 has no pull request open yet.
    const answer = async (outcome: string) => {
      vi.resetModules();
      const { bridgeApi: fresh } = await import("./api");
      vi.stubGlobal("location", { search: `?mockOpenPullRequest=${outcome}` });
      try {
        const prepared = await fresh.prepareOpenPullRequest("session-1", "T", "B", false);
        if (prepared.status !== "prepared") throw new Error(`expected a prepared pull request, got ${prepared.reason}`);
        const result = await fresh.openPullRequest("session-1", prepared.approvalId, "T", "B", false, "main");
        const linked = (await fresh.githubSessionPrs("session-1")).pullRequests.length;
        return { result, linked };
      } finally {
        vi.unstubAllGlobals();
      }
    };
    const differs = await answer("openedDiffers");
    expect(differs.result).toMatchObject({ status: "openedDiffers", recorded: false, approvedBase: "main", githubBase: "main" });
    if (differs.result.status !== "openedDiffers") throw new Error("expected openedDiffers");
    expect(differs.result.githubHeadSha).not.toBe(differs.result.approvedHeadSha);
    const unconfirmed = await answer("unconfirmed");
    expect(unconfirmed.result).toMatchObject({ status: "created", readBack: { status: "unconfirmed" }, pullRequest: { headSha: "" } });
    const opened = await answer("openedUnconfirmed");
    expect(opened.result).toMatchObject({ status: "openedUnconfirmed", recorded: false, readBack: { status: "unconfirmed" } });
    const elsewhere = await answer("openedElsewhere");
    expect(elsewhere.result).toMatchObject({ status: "openedElsewhere", approvedRepository: "github.com/example/bridge" });
    expect(opened.linked).toBe(elsewhere.linked);
    expect(differs.linked).toBe(elsewhere.linked);
  });

  it("refuses an approval once its two minutes are up", async () => {
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(2_000_000);
      const prepared = await prepare("session-1", "T", "B");
      expect(Date.parse(prepared.expiresAt)).toBe(2_120_000);
      now.mockReturnValue(2_120_000);
      expect(await bridgeApi.openPullRequest("session-1", prepared.approvalId, "T", "B", false, "main"))
        .toMatchObject({ status: "refused", reason: "approval_expired" });
    } finally {
      now.mockRestore();
    }
  });
});

describe("parseMockLoad", () => {
  it("is off without the parameter", () => {
    expect(parseMockLoad("")).toBeNull();
    expect(parseMockLoad("?other=1")).toBeNull();
  });

  it("fills the defaults and takes the parts it was given", () => {
    expect(parseMockLoad("?mockLoad=")).toEqual({ chats: 40, running: 6, turns: 300, live: 0 });
    expect(parseMockLoad("?mockLoad=chats:100,running:12,turns:1000,live:1")).toEqual({ chats: 100, running: 12, turns: 1000, live: 1 });
    expect(parseMockLoad("?mockLoad=drafts:100")).toEqual({ chats: 40, running: 6, turns: 300, live: 0, drafts: 100 });
  });

  it("clamps a load the mock cannot hold and ignores junk", () => {
    expect(parseMockLoad("?mockLoad=chats:9999,turns:99999,live:7")).toEqual({ chats: 500, running: 6, turns: 5000, live: 1 });
    expect(parseMockLoad("?mockLoad=chats:3,running:10")).toEqual({ chats: 3, running: 2, turns: 300, live: 0 });
    expect(parseMockLoad("?mockLoad=chats:-4,turns:x,bogus:3")).toEqual({ chats: 40, running: 6, turns: 300, live: 0 });
  });
});
