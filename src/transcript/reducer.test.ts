import { describe, expect, it, vi } from "vitest";
import { normalizeAgentEvent, normalizeSessionEntry } from "./codec";
import { reduceTranscript } from "./reducer";
import { acpOtherStream, durableEntriesFrom } from "./golden";
import { asWireKind } from "./wire";
import type { AgentEvent, SessionEntry } from "../types";

const live = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind),
  itemId: null, role: null, status: null, title: null, text: null, data: {},
  providerMeta: {}, createdAt: "now", ...overrides,
});

const reduce = (events: AgentEvent[]) => reduceTranscript(events.map(normalizeAgentEvent));

const entry = (id: string, parentEntryId: string | null, kind: string, payload: Record<string, unknown>, sequence: number): SessionEntry => ({
  id, sessionId: "s", parentEntryId, sequence, semanticSchemaVersion: 2, kind, payload,
  providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
});

describe("reduceTranscript", () => {
  it("keeps a message of photos alone, and drops one with nothing in it", () => {
    const photo = { mediaType: "image/png", dataUri: "data:image/png;base64,aGk=" };
    const items = reduce([
      live(1, "message.completed", { itemId: "u1", role: "user", text: "", data: { attachments: [photo] } }),
      live(2, "message.completed", { itemId: "u2", role: "user", text: "  ", data: {} }),
    ]);
    expect(items.map(item => item.itemId)).toEqual(["u1"]);
  });


  it("keeps an anonymous call's identity when a progress update names it", () => {
    const started = live(1, "tool.started", { itemId: "context", status: "inProgress", data: { kind: "other" } });
    const progress = live(0, "tool.progress", { sequence: 0, itemId: "context", title: "Resolve project context", status: "inProgress" });
    const completed = live(2, "tool.completed", { itemId: "context", status: "completed" });
    const [initial] = reduce([started]);
    const [named] = reduce([started, progress]);
    const finished = reduce([started, progress, completed]);
    expect(initial.tool?.pendingIdentity).toBe(true);
    expect(named).toMatchObject({ key: initial.key, identity: initial.identity, title: "Resolve project context" });
    expect(named.tool?.doing).toBe("Running: Resolve project context");
    expect(named.tool?.pendingIdentity).not.toBe(true);
    expect(finished).toHaveLength(1);
    expect(finished[0].tool?.done).toBe("Finished: Resolve project context");
  });

  it("folds a tool lifecycle into one row", () => {
    const items = reduce([
      live(1, "command.started", { itemId: "c", title: "bun test", status: "inProgress", data: { type: "commandExecution", command: "bun test" } }),
      live(2, "command.output_delta", { itemId: "c", sequence: 0, text: "pass 1\n", status: "inProgress" }),
      live(3, "command.output_delta", { itemId: "c", sequence: 0, text: "pass 2\n", status: "inProgress" }),
      live(4, "command.completed", { itemId: "c", status: "completed", data: { type: "commandExecution", exitCode: 0 } }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "activity", status: "completed", text: "pass 1\npass 2\n" });
    expect(items[0].tool).toMatchObject({ verb: "run", command: "bun test", exitCode: 0 });
  });

  it("keeps a subagent stamp on tool, message and reasoning rows", () => {
    const subagent = { sessionId: "ses_child", agent: "general", title: "Look up the facts" };
    const items = reduce([
      live(1, "turn.started", { status: "working" }),
      live(2, "tool.started", { itemId: "task", title: "Look up the facts", status: "inProgress", data: { tool: "task" } }),
      live(3, "reasoning.completed", { itemId: "r1", status: "completed", text: "Reading the file.", data: { subagent } }),
      live(4, "command.completed", { itemId: "c1", title: "cat facts.txt", status: "completed", data: { command: "cat facts.txt", subagent } }),
      live(5, "message.completed", { itemId: "m1", role: "assistant", status: "completed", text: "The answer is 42.", data: { subagent } }),
      live(6, "message.completed", { itemId: "m2", role: "assistant", status: "completed", text: "It is 42.", data: {} }),
    ]);
    const stamped = items.filter(item => item.data.subagent !== undefined).map(item => item.type);
    expect(stamped).toEqual(["reasoning", "activity", "message"]);
    expect(items.find(item => item.itemId === "task")?.data.subagent).toBeUndefined();
    expect(items.find(item => item.itemId === "m2")?.data.subagent).toBeUndefined();
    expect(items.find(item => item.itemId === "c1")?.data.subagent).toEqual(subagent);
  });

  it("folds a replayed lifecycle by item id, across two forest entries", () => {
    const items = reduceTranscript([
      normalizeSessionEntry(entry("e1", null, "command.started", { itemId: "c", status: "inProgress", data: { command: "bun test" } }, 1))!,
      normalizeSessionEntry(entry("e2", "e1", "command.completed", { itemId: "c", status: "completed", data: { command: "bun test", exitCode: 0 } }, 2))!,
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: "entry:e1", status: "completed" });
  });

  it("folds an approval resolution onto its request and keeps the request's own id", () => {
    const items = reduce([
      live(7, "approval.requested", { title: "Approve command", status: "pending" }),
      live(8, "approval.resolved", { data: { requestEventId: 7, decision: "accept" } }),
    ]);
    expect(items).toEqual([expect.objectContaining({ type: "approval", eventId: 7, status: "accept" })]);
  });

  it("drops an answer whose request is not on this branch", () => {
    // A bare "resolved" row says nothing on its own, and a live window that
    // opened after the request would otherwise grow one.
    expect(reduce([live(8, "approval.resolved", { data: { requestEventId: 7, decision: "accept" } })])).toEqual([]);
  });

  it("does not let an approval join the tool call it is about", () => {
    // Claude sends the permission request under the tool's own item id. Sharing
    // the row would make the command answer for the approval and give both the
    // same identity in the live/durable merge.
    const items = reduce([
      live(1, "command.started", { itemId: "tool-1", title: "bun test", status: "inProgress" }),
      live(2, "permission.requested", { itemId: "tool-1", title: "Run this command?", status: "pending" }),
      live(3, "command.completed", { itemId: "tool-1", status: "completed" }),
    ]);
    expect(items.map(item => item.type)).toEqual(["activity", "permission"]);
    expect(items[0].itemId).toBe("tool-1");
    expect(items[1].itemId).toBeUndefined();
  });

  describe("a question card stands for the call that asked it", () => {
    // Claude's AskUserQuestion reaches Bridge twice: as the assistant's
    // tool_use and as the can_use_tool request that becomes the card. Both
    // carry the same tool id, and the card is the one the person answers.
    const questionData = { tool_use_id: "toolu_q", tool_name: "AskUserQuestion", requestMethod: "claude.askUserQuestion", interactionKind: "question" };
    const toolData = (phase: string) => ({ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", phase });
    const questionLive = (id: number) => live(id, "question.requested", { itemId: "toolu_q", title: "Junk chats", status: "pending", data: questionData });
    const toolStarted = (id: number, phase: string) => live(id, "tool.started", { itemId: "toolu_q", title: "AskUserQuestion", status: "inProgress", data: toolData(phase) });
    const toolCompleted = (id: number) => live(id, "tool.completed", { itemId: "toolu_q", status: "completed", data: { type: "tool_result", tool_use_id: "toolu_q" } });

    it("hides the tool row when the question arrives first", () => {
      const items = reduce([
        questionLive(1),
        live(2, "reasoning.completed", { itemId: "r1", status: "completed", text: "Asking which way to go." }),
        toolStarted(3, "preparing"),
        toolStarted(4, "running"),
      ]);
      expect(items.map(item => item.type)).toEqual(["question", "reasoning"]);
    });

    it("hides the tool row when the tool arrives first and after it completes", () => {
      const items = reduce([
        toolStarted(1, "preparing"),
        toolStarted(2, "running"),
        questionLive(3),
        live(4, "question.resolved", { itemId: "toolu_q", status: "answered", data: { requestEventId: 3, decision: "answer" } }),
        toolCompleted(5),
      ]);
      expect(items.map(item => item.type)).toEqual(["question"]);
      expect(items[0].status).toBe("answered");
    });

    it("hides the replayed tool row too", () => {
      const items = reduceTranscript([
        entry("e1", null, "question.requested", { itemId: "toolu_q", status: "pending", title: "Junk chats", data: questionData }, 1),
        entry("e2", "e1", "tool.started", { itemId: "toolu_q", status: "inProgress", title: "AskUserQuestion", data: toolData("running") }, 2),
        entry("e3", "e2", "tool.completed", { itemId: "toolu_q", status: "completed", data: { type: "tool_result", tool_use_id: "toolu_q" } }, 3),
      ].map(value => normalizeSessionEntry(value)!));
      expect(items.map(item => item.type)).toEqual(["question"]);
    });

    it("keeps an MCP tool row its elicitation asks about", () => {
      // Codex's elicitation names the MCP call that is doing real work; the
      // call is not the question, so its row stays beside the card.
      const items = reduce([
        live(1, "tool.started", { itemId: "mcp-1", title: "deploy", status: "inProgress", data: { type: "mcpToolCall", tool: "deploy" } }),
        live(2, "question.requested", { itemId: "mcp-1", title: "Tool input required", status: "pending", data: { requestMethod: "mcpServer/elicitation/request", interactionKind: "question" } }),
      ]);
      expect(items.map(item => item.type)).toEqual(["activity", "question"]);
    });

    it("keeps unrelated tool rows", () => {
      const items = reduce([
        live(1, "command.started", { itemId: "toolu_cmd", title: "ls", status: "inProgress", data: { command: "ls" } }),
        questionLive(2),
        toolStarted(3, "running"),
      ]);
      expect(items.map(item => [item.type, item.itemId])).toEqual([["activity", "toolu_cmd"], ["question", undefined]]);
    });
  });

  it("settles a thinking.started row of default status when the turn ends", () => {
    const items = reduce([
      live(1, "reasoning.started", { itemId: "r1", text: "Thinking deeply..." }),
      live(2, "turn.completed", { status: "completed" }),
    ]);
    expect(items).toEqual([expect.objectContaining({ type: "reasoning", status: "completed", text: "Thinking deeply..." })]);
  });

  it("settles streaming thinking when the turn ends", () => {
    const items = reduce([
      live(1, "reasoning.delta", { sequence: 0, text: "Thinking deeply..." }),
      live(2, "turn.completed", { status: "completed" }),
    ]);
    expect(items).toEqual([expect.objectContaining({ type: "reasoning", status: "completed", text: "Thinking deeply..." })]);
  });

  it("settles a thinking row a provider left in progress", () => {
    const items = reduce([
      live(1, "reasoning.started", { itemId: "r1", status: "inProgress", text: "Thinking deeply..." }),
      live(2, "turn.completed", { status: "completed" }),
    ]);
    expect(items).toEqual([expect.objectContaining({ type: "reasoning", status: "completed" })]);
  });

  it("settles turns without walking the whole fold each time", () => {
    const events: AgentEvent[] = [];
    let id = 1;
    for (let turn = 0; turn < 200; turn += 1) {
      events.push(live(id++, "turn.started", { status: "working" }));
      events.push(live(id++, "reasoning.delta", { sequence: 0, itemId: `r${turn}`, text: `thinking ${turn}` }));
      for (let index = 0; index < 100; index += 1) {
        events.push(live(id++, "message.completed", {
          itemId: `m${turn}-${index}`, role: "assistant", status: "completed", text: `message ${turn}-${index}`,
        }));
      }
      events.push(live(id++, "turn.completed", { status: "completed" }));
    }
    // Count the sizes of maps traversed, independently of CPU/JIT timings.
    // Scanning every row on each of the 200 settles visits ~2,000,000 entries.
    let visited = 0;
    const values = Map.prototype.values;
    const spy = vi.spyOn(Map.prototype, "values").mockImplementation(function(this: Map<unknown, unknown>) {
      visited += this.size;
      return values.call(this);
    });
    const items = (() => {
      try { return reduce(events); }
      finally { spy.mockRestore(); }
    })();
    expect(items).toHaveLength(20_200);
    expect(items.filter(item => item.type === "reasoning").every(item => item.status === "completed")).toBe(true);
    // One final pass over the fold is unavoidable; the per-turn scans are not.
    expect(visited).toBeLessThan(60_000);
  });

  it("keeps separate thinking cards across turns when the provider names none", () => {
    const items = reduce([
      live(1, "turn.started"), live(2, "reasoning.delta", { sequence: 0, text: "Turn 1" }), live(3, "turn.completed"),
      live(4, "turn.started"), live(5, "reasoning.delta", { sequence: 0, text: "Turn 2" }), live(6, "turn.completed"),
    ]);
    expect(items.map(item => item.text)).toEqual(["Turn 1", "Turn 2"]);
  });

  it("orders sequence-0 frames where they streamed, not above the turn", () => {
    const items = reduce([
      live(0, "message.delta", { sequence: 0, itemId: "m1", role: "assistant", text: "Let me check." }),
      live(41, "tool.started", { itemId: "t1", title: "sqlite3", status: "inProgress" }),
      live(42, "tool.completed", { itemId: "t1", status: "completed" }),
      live(0, "message.delta", { sequence: 0, itemId: "m2", role: "assistant", text: "Found it." }),
    ]);
    expect(items.map(item => item.type)).toEqual(["message", "activity", "message"]);
  });

  it("preserves itemId and identity on message.delta so completion does not re-key the row", () => {
    const streaming = reduce([
      live(0, "message.delta", { sequence: 0, itemId: "acp-message-42", role: "assistant", text: "Hello " }),
      live(0, "message.delta", { sequence: 0, itemId: "acp-message-42", role: "assistant", text: "world" }),
    ]);
    const settled = reduce([
      live(0, "message.delta", { sequence: 0, itemId: "acp-message-42", role: "assistant", text: "Hello " }),
      live(0, "message.delta", { sequence: 0, itemId: "acp-message-42", role: "assistant", text: "world" }),
      live(99, "message.completed", { sequence: 99, itemId: "acp-message-42", role: "assistant", text: "Hello world" }),
    ]);
    expect(streaming).toHaveLength(1);
    expect(streaming[0].itemId).toBe("acp-message-42");
    expect(streaming[0].identity).toBe("acp-message-42");
    expect(settled).toHaveLength(1);
    expect(settled[0].identity).toBe(streaming[0].identity);
  });

  it("preserves canonical bridgeMcp arguments when a tool completion omits rawInput", () => {
    const page = { html: "<p>chart</p>", title: "Chart", height: 220 };
    const items = reduce([
      live(1, "tool.started", {
        itemId: "call_1",
        status: "inProgress",
        title: "MCP Tool html_render",
        data: { bridgeMcp: { server: "bridge", tool: "html_render", arguments: page } },
      }),
      live(2, "tool.completed", {
        itemId: "call_1",
        status: "completed",
        title: "MCP Tool html_render",
        data: { bridgeMcp: { server: "bridge", tool: "html_render" }, content: [{ type: "content", content: { type: "text", text: "Shown." } }] },
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].data.bridgeMcp).toEqual({ server: "bridge", tool: "html_render", arguments: page });
  });

  it("surfaces an unknown event as a raw row, never as activity", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const items = reduce([live(1, "telepathy.received", { data: { thought: "hi" } })]);
    expect(items).toEqual([expect.objectContaining({
      type: "raw",
      title: "Unrecognized event: telepathy.received",
      data: expect.objectContaining({ wireKind: "telepathy.received", collapsed: true, inspectable: true }),
    })]);
    vi.restoreAllMocks();
  });

  /* ── Turn stamping ─────────────────────────────────────────────────────
     The index has to come from something the forest also stores. A turn
     marker is transient — sequence 0, never persisted — so counting those
     alone would give a reload a different set of turns than the live window
     the reader just watched. */

  it("stamps every row with the turn its user message opened", () => {
    const items = reduce([
      live(1, "message.completed", { itemId: "u1", role: "user", text: "first", status: "completed" }),
      live(2, "command.started", { itemId: "c1", title: "ls", status: "inProgress" }),
      live(3, "message.completed", { itemId: "a1", role: "assistant", text: "done", status: "completed" }),
      live(4, "message.completed", { itemId: "u2", role: "user", text: "second", status: "completed" }),
      live(5, "command.started", { itemId: "c2", title: "pwd", status: "inProgress" }),
    ]);
    expect(items.map(item => [item.itemId, item.turn])).toEqual([
      ["u1", 1], ["c1", 1], ["a1", 1], ["u2", 2], ["c2", 2],
    ]);
  });

  it("does not count the same boundary twice when a turn marker follows the user", () => {
    const items = reduce([
      live(1, "message.completed", { itemId: "u1", role: "user", text: "go", status: "completed" }),
      live(0, "turn.started", { sequence: 0 }),
      live(2, "command.started", { itemId: "c1", title: "ls", status: "inProgress" }),
    ]);
    expect(items.map(item => item.turn)).toEqual([1, 1]);
  });

  it("lets a turn marker open a turn the user did not ask for", () => {
    // A continuation the model started on its own still separates its work
    // from the turn before it.
    const items = reduce([
      live(1, "message.completed", { itemId: "u1", role: "user", text: "go", status: "completed" }),
      live(0, "turn.started", { sequence: 0 }),
      live(2, "command.started", { itemId: "c1", title: "ls", status: "inProgress" }),
      live(0, "turn.started", { sequence: 0 }),
      live(3, "command.started", { itemId: "c2", title: "pwd", status: "inProgress" }),
    ]);
    expect(items.map(item => item.turn)).toEqual([1, 1, 2]);
  });

  it("counts one turn once when the marker opens it before the user's message", () => {
    // Codex announces the turn and then echoes the prompt inside it. Counting
    // both frames numbered one real turn twice, so a run split in half.
    const items = reduce([
      live(0, "turn.started", { sequence: 0 }),
      live(1, "message.completed", { itemId: "u1", role: "user", text: "go", status: "completed" }),
      live(2, "command.started", { itemId: "c1", title: "ls", status: "inProgress" }),
      live(0, "turn.completed", { sequence: 0 }),
      live(0, "turn.started", { sequence: 0 }),
      live(3, "message.completed", { itemId: "u2", role: "user", text: "again", status: "completed" }),
      live(4, "command.started", { itemId: "c2", title: "pwd", status: "inProgress" }),
    ]);
    expect(items.map(item => item.turn)).toEqual([1, 1, 2, 2]);
  });

  it("counts one turn once when the user's message opens it before the marker", () => {
    const items = reduce([
      live(1, "message.completed", { itemId: "u1", role: "user", text: "go", status: "completed" }),
      live(0, "turn.started", { sequence: 0 }),
      live(2, "command.started", { itemId: "c1", title: "ls", status: "inProgress" }),
      live(0, "turn.completed", { sequence: 0 }),
      live(3, "message.completed", { itemId: "u2", role: "user", text: "again", status: "completed" }),
      live(0, "turn.started", { sequence: 0 }),
      live(4, "command.started", { itemId: "c2", title: "pwd", status: "inProgress" }),
    ]);
    expect(items.map(item => item.turn)).toEqual([1, 1, 2, 2]);
  });

  it("counts markers alone when no user message accompanies them", () => {
    const items = reduce([
      live(0, "turn.started", { sequence: 0 }),
      live(1, "command.started", { itemId: "c1", title: "ls", status: "inProgress" }),
      live(0, "turn.completed", { sequence: 0 }),
      live(0, "turn.started", { sequence: 0 }),
      live(2, "command.started", { itemId: "c2", title: "pwd", status: "inProgress" }),
    ]);
    expect(items.map(item => item.turn)).toEqual([1, 2]);
  });

  // The fourth shape — a durable branch of user messages with no markers at
  // all — is the case below: the forest never stores a turn marker.
  it("agrees with the durable projection about which turn a row belongs to", () => {
    const persisted = [
      entry("e1", null, "user.message", { itemId: "u1", role: "user", text: "go", status: "completed" }, 1),
      entry("e2", "e1", "command.started", { itemId: "c1", status: "inProgress", data: { command: "ls" } }, 2),
      entry("e3", "e2", "user.message", { itemId: "u2", role: "user", text: "again", status: "completed" }, 3),
      entry("e4", "e3", "command.started", { itemId: "c2", status: "inProgress", data: { command: "pwd" } }, 4),
    ];
    const items = reduceTranscript(persisted.map(value => normalizeSessionEntry(value)!));
    expect(items.map(item => item.turn)).toEqual([1, 1, 2, 2]);
  });

  it("is a pure function of its input", () => {
    const events = [
      live(1, "message.completed", { itemId: "m", role: "assistant", text: "hi", status: "completed" }),
      live(2, "command.started", { itemId: "c", title: "bun test", status: "inProgress" }),
    ].map(normalizeAgentEvent);
    const before = JSON.stringify(events);
    expect(reduceTranscript(events)).toEqual(reduceTranscript(events));
    expect(JSON.stringify(events)).toBe(before);
  });

  it("keeps the harness's own boundary out of Bridge's maintenance window", () => {
    // A Bridge checkpoint request opens a window in which the model's prose is
    // protocol traffic rather than conversation. A native compaction is not
    // part of that exchange, so it must neither open the window nor close one
    // a checkpoint request opened, which would let the checkpoint's own reply
    // land in the transcript as a message.
    const items = reduce([
      live(1, "compaction.requested", { data: { reason: "phase_boundary" } }),
      live(2, "context.compacted", { status: "completed", data: { harness: "claude", preTokens: 180_000, postTokens: 20_000 } }),
      live(3, "message.completed", { role: "assistant", text: '{"schemaVersion":1,"summary":"internal"}' }),
    ]);
    expect(items.map(item => item.type)).toEqual(["compaction", "context-compacted"]);
    expect(items.find(item => item.type === "context-compacted")).toMatchObject({
      title: "Context compacted",
      text: "Claude summarised its context, 180k tokens down to 20k tokens.",
    });
  });

  it("draws a native boundary on its own row, never folded into a Bridge one", () => {
    const items = reduce([
      live(1, "context.compacted", { status: "completed", data: { harness: "codex" } }),
      live(2, "compaction.requested", { data: { reason: "manual" } }),
      live(3, "compaction", { data: { summary: "Saved the plan", reason: "manual" } }),
    ]);
    // A request and the boundary it commits are already two rows. What this
    // pins is that neither of them absorbs the native one.
    expect(items.map(item => item.type)).toEqual(["context-compacted", "compaction", "compaction"]);
    expect(items[1]).toMatchObject({ status: "requested" });
    expect(items[2]).toMatchObject({ title: "Summary saved" });
  });

  it("draws nothing for a compaction in flight; the status row and the boundary carry it", () => {
    // Two announcements, because Bridge and the harness each make one. Neither
    // may leave a row behind: the transcript keeps the boundary, not the wait.
    const items = reduce([
      live(0, "context.compacting", { sequence: 0, status: "inProgress", data: { harness: "claude" } }),
      live(0, "context.compacting", { sequence: 0, status: "inProgress", data: { harness: "claude" } }),
      live(3, "context.compacted", { status: "completed", data: { harness: "claude" } }),
    ]);
    expect(items.map(item => item.type)).toEqual(["context-compacted"]);
  });

  it("keeps messages visible during and after a background model-switch handoff checkpoint", () => {
    // A model switch starts a background handoff summary on the detached
    // outgoing runtime (`background: true`) and settles it with a standalone
    // `checkpoint` entry — never a `compaction` boundary. Neither the in-flight
    // request nor the checkpoint may suppress conversation on the new runtime.
    const persisted = [
      entry("e1", null, "compaction.requested", { reason: "before_downgrade", background: true }, 1),
      entry("e2", "e1", "session.model_changed", { text: "Switched models" }, 2),
      entry("e3", "e2", "user.message", { itemId: "u1", role: "user", text: "Continue while handoff runs", status: "completed" }, 3),
      entry("e4", "e3", "checkpoint", { summary: "Previous model summary" }, 4),
      entry("e5", "e4", "assistant.message", { itemId: "a1", role: "assistant", text: "Here is the full reply", status: "completed" }, 5),
    ];
    const durableItems = reduceTranscript(persisted.map(value => normalizeSessionEntry(value)!));
    expect(durableItems.filter(item => item.type === "message").map(item => [item.role, item.text])).toEqual([
      ["user", "Continue while handoff runs"],
      ["assistant", "Here is the full reply"],
    ]);

    const liveItems = reduce([
      live(1, "compaction.requested", { data: { reason: "before_downgrade", background: true } }),
      live(2, "message.completed", { itemId: "u1", role: "user", text: "Continue while handoff runs" }),
      live(3, "checkpoint", { data: { summary: "Previous model summary" } }),
      live(4, "message.completed", { itemId: "a1", role: "assistant", text: "Here is the full reply" }),
    ]);
    expect(liveItems.filter(item => item.type === "message").map(item => [item.role, item.text])).toEqual([
      ["user", "Continue while handoff runs"],
      ["assistant", "Here is the full reply"],
    ]);
  });

  it("closes a foreground compaction window when settled by a standalone checkpoint", () => {
    // Older entries or foreground handoffs without `background: true` still
    // hide internal checkpoint prose before `checkpoint`, then resume normal
    // messages once `checkpoint` lands.
    const persisted = [
      entry("e1", null, "compaction.requested", { reason: "before_downgrade" }, 1),
      entry("e2", "e1", "assistant.message", { itemId: "internal", role: "assistant", text: '{"schemaVersion":1,"summary":"internal"}', status: "completed" }, 2),
      entry("e3", "e2", "checkpoint", { summary: "Handoff summary", reason: "before_downgrade" }, 3),
      entry("e4", "e3", "user.message", { itemId: "u1", role: "user", text: "Next question", status: "completed" }, 4),
      entry("e5", "e4", "assistant.message", { itemId: "a1", role: "assistant", text: "Visible answer", status: "completed" }, 5),
    ];
    const items = reduceTranscript(persisted.map(value => normalizeSessionEntry(value)!));
    expect(items.filter(item => item.type === "message").map(item => [item.role, item.text])).toEqual([
      ["user", "Next question"],
      ["assistant", "Visible answer"],
    ]);
  });
});


describe("ACP title-less updates", () => {
  it("retains the start title through progress and completion, live and replayed", () => {
    const frames = acpOtherStream();
    for (const count of [1, 2, 3]) {
      const stream = frames.slice(0, count);
      const liveRows = reduce(stream);
      const replayRows = reduceTranscript(durableEntriesFrom("cursor", stream).map(entry => normalizeSessionEntry(entry)!));
      for (const rows of [liveRows, replayRows]) {
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ title: "Resolve project context", tool: {
          doing: "Running: Resolve project context", done: "Finished: Resolve project context",
          status: count === 3 ? "completed" : "running",
        } });
        expect(rows[0].tool?.target).toBeUndefined();
      }
      expect(replayRows[0].tool).toEqual(liveRows[0].tool);
    }
  });
});
