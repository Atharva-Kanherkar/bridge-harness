import { describe, expect, it } from "vitest";
import { normalizeAgentEvent } from "./codec";
import { asWireKind } from "./wire";
import { mergeConversationProjections, projectSessionConversation, reduceConversation } from "../conversation";
import { alignTurns, groupItems } from "./grouping";
import type { ConversationItem } from "./item";
import { durableEntries, durableEntriesFrom, HARNESSES, harnessStream, reduceHarness, type GoldenHarness } from "./golden";

const EXPECTED_ROWS = [
  { type: "message", role: "user", status: "completed" },
  { type: "reasoning", status: "completed" },
  { type: "activity", status: "completed", verb: "run" },
  { type: "reasoning", status: "completed" },
  { type: "activity", status: "completed", verb: "read" },
  { type: "diff", status: "completed", verb: "edit" },
  { type: "message", role: "assistant", status: "completed" },
] as const;

const EXPECTED_EVENT_TYPES: Record<GoldenHarness, string[]> = {
  claude: [
    "message.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.completed",
    "tool.started", "tool.completed",
    "message.delta", "message.completed",
    "turn.completed",
  ],
  codex: [
    "message.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.progress", "tool.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.completed",
    "tool.started", "tool.completed",
    "message.delta", "message.completed",
    "turn.completed",
  ],
  cursor: [
    "message.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.progress", "tool.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.completed",
    "tool.started", "tool.completed",
    "message.delta", "message.completed",
    "turn.completed",
  ],
  opencode: [
    "message.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.started", "tool.completed",
    "thinking.delta", "thinking.completed",
    "tool.started", "tool.completed",
    "tool.started", "tool.completed",
    "message.delta", "message.completed",
    "turn.completed",
  ],
};

const REPORTS_EXIT_CODE: Record<GoldenHarness, boolean> = {
  claude: false, codex: true, cursor: false, opencode: true,
};

describe("golden streams", () => {
  it.each(HARNESSES)("normalizes every %s frame into the union, never into unknown", harness => {
    const events = harnessStream(harness).map(normalizeAgentEvent);
    expect(events.filter(event => event.type === "unknown")).toEqual([]);
    expect(events.map(event => event.type)).toEqual(EXPECTED_EVENT_TYPES[harness]);
  });

  it.each(HARNESSES)("puts %s's three calls on the same three surfaces", harness => {
    const surfaces = new Map<string, string>();
    for (const event of harnessStream(harness).map(normalizeAgentEvent)) {
      if (event.type !== "tool.started") continue;
      const id = event.envelope.itemId ?? event.envelope.key ?? "";
      if (!surfaces.has(id)) surfaces.set(id, event.surface);
    }
    expect([...surfaces.values()]).toEqual(["activity", "activity", "diff"]);
  });

  it.each(HARNESSES)("reduces the %s turn to the same rows", harness => {
    const rows = reduceHarness(harness).map(item => ({
      type: item.type,
      ...(item.role ? { role: item.role } : {}),
      status: item.status,
      ...(item.tool && item.type !== "message" && item.type !== "reasoning" ? { verb: item.tool.verb } : {}),
    }));
    expect(rows).toEqual(EXPECTED_ROWS.map(row => ({ ...row })));
  });

  it.each(HARNESSES)("says the same thing about %s's tool calls", harness => {
    const items = reduceHarness(harness);
    const [command, read, edit] = items.filter(item => item.type === "activity" || item.type === "diff");

    expect(command.tool?.command).toBe("bun test");
    expect(command.tool?.output).toContain("1 failing");

    expect(read.tool?.target).toBe("lib.rs");
    expect(read.tool?.path).toBe("src/lib.rs");
    expect(read.tool?.output).toContain("fn a() {}");

    expect(edit.tool?.target).toBe("lib.rs");
    expect(edit.tool?.path).toBe("src/lib.rs");
    expect(edit.tool?.patch).toContain("+fn a() { 1 }");
    expect(edit.tool?.patch).toContain("-fn a() {}");
  });

  it.each(HARNESSES)("reports %s's exit code only where the protocol has one", harness => {
    const [command] = reduceHarness(harness).filter(item => item.type === "activity");
    expect(command.tool?.exitCode).toBe(REPORTS_EXIT_CODE[harness] ? 1 : undefined);
  });

  it("reads the same prose out of all four", () => {
    for (const harness of HARNESSES) {
      const messages = reduceHarness(harness).filter(item => item.type === "message");
      expect(messages.map(item => item.text)).toEqual([
        "Run the tests and fix the failing case.",
        "Fixed the assertion in src/lib.rs.",
      ]);
      const thoughts = reduceHarness(harness).filter(item => item.type === "reasoning");
      expect(thoughts.map(item => item.text)).toEqual([
        "Start with the suite.",
        "Read the file it points at.",
      ]);
    }
  });

  function projectRow(item: ConversationItem) {
    return {
      type: item.type,
      ...(item.role ? { role: item.role } : {}),
      status: item.status,
      turn: item.turn,
      verb: item.tool?.verb,
      target: item.tool?.target,
      path: item.tool?.path,
      hasPatch: !!item.tool?.patch,
    };
  }

  it.each(HARNESSES)("agrees between the live and durable projections of the %s turn", harness => {
    const liveRows = reduceHarness(harness).map(projectRow);
    const entries = durableEntries(harness);
    const lastEntryId = entries.at(-1)?.id ?? null;
    const durableRows = projectSessionConversation(entries, lastEntryId).map(projectRow);
    expect(durableRows).toEqual(liveRows);
  });
});

describe("golden streams with unnamed reasoning", () => {
  const unnamed = (harness: GoldenHarness) =>
    harnessStream(harness).map(event => String(event.kind).startsWith("reasoning") ? { ...event, itemId: null } : event);

  it.each(HARNESSES)("never shows a %s thought twice, at any live and durable cut", harness => {
    const frames = unnamed(harness);
    expect(frames.some(event => String(event.kind).startsWith("reasoning") && event.itemId === null)).toBe(true);
    const entries = durableEntriesFrom(harness, frames);
    let thoughts = 0;
    for (let liveCut = 1; liveCut <= frames.length; liveCut += 1) {
      const live = reduceConversation(frames.slice(0, liveCut));
      for (let cut = 0; cut <= entries.length; cut += 1) {
        const forest = entries.slice(0, cut);
        const merged = alignTurns(mergeConversationProjections(projectSessionConversation(forest, forest.at(-1)?.id ?? null), live));
        for (const row of groupItems(merged)) {
          if (row.kind !== "item" || row.item.type !== "reasoning") continue;
          thoughts += 1;
          const lines = row.item.text.split("\n");
          expect(new Set(lines).size, `live ${liveCut}, forest ${cut}: ${JSON.stringify(row.item.text)}`).toBe(lines.length);
        }
      }
    }
    expect(thoughts).toBeGreaterThan(0);
  });
});

describe("golden streams with auto-approved calls", () => {
  const ASKS_LIKE_ACP: Record<GoldenHarness, boolean> = { claude: false, codex: false, cursor: true, opencode: false };

  const withApprovals = (harness: GoldenHarness) => {
    const frames = harnessStream(harness);
    const out: typeof frames = [];
    const extra = (kind: string, fields: Partial<(typeof frames)[number]>) => ({
      ...frames[0], id: 0, sequence: 1, kind: asWireKind(kind), itemId: null, role: null, status: null,
      title: null, text: null, data: {}, providerMeta: { adapter: harness }, ...fields,
    });
    if (ASKS_LIKE_ACP[harness]) {
      out.push(extra("commands.updated", { title: "3 commands", data: { sessionUpdate: "available_commands_update", availableCommands: [] } }));
    }
    const asked = new Set<string>();
    for (const frame of frames) {
      out.push(frame);
      const kind = String(frame.kind);
      if (!kind.endsWith(".started") || !frame.itemId || asked.has(frame.itemId)) continue;
      if (!["tool.", "command.", "file_change.", "item."].some(prefix => kind.startsWith(prefix))) continue;
      asked.add(frame.itemId);
      const reason = "Auto-approve provider permissions";
      out.push(extra("permission.requested", {
        itemId: frame.itemId, status: "settling", title: frame.title,
        data: { requestId: asked.size, interactionKind: "permission", actions: [{ decision: "acceptForSession", optionId: "allow_always", label: "Allow Always" }], resolvedBy: "policy", resolutionReason: reason },
      }));
      const decision = { decision: "acceptForSession", optionId: "allow_always", resolvedBy: "policy", reason };
      out.push(extra("permission.resolving", { itemId: frame.itemId, status: "settling", title: "Applying permission decision", data: decision }));
      out.push(extra("permission.resolved", { itemId: frame.itemId, status: "allowed_for_session", title: "Permission resolved", data: decision }));
      if (ASKS_LIKE_ACP[harness]) out.push(extra("approval.settled", { status: "selected", data: { requestId: asked.size, outcome: "selected" } }));
    }
    let next = 0;
    return out.map(frame => {
      if (frame.sequence <= 0) return frame;
      next += 1;
      return { ...frame, id: next, sequence: next };
    });
  };

  const shapeOf = (items: ConversationItem[]) =>
    groupItems(alignTurns(items)).map(row => row.kind === "item" ? row.item.type : `${row.kind}(${row.items.map(item => item.type).join(",")})`);

  it.each(HARNESSES)("draws a %s turn the same whether or not policy answered its asks", harness => {
    const plain = harnessStream(harness);
    const approved = withApprovals(harness);
    expect(approved.filter(frame => String(frame.kind) === "permission.requested").length).toBeGreaterThan(0);

    const expected = shapeOf(reduceConversation(plain));
    expect(shapeOf(reduceConversation(approved)), "live").toEqual(expected);
    const entries = durableEntriesFrom(harness, approved);
    expect(shapeOf(projectSessionConversation(entries, entries.at(-1)?.id ?? null)), "replayed").toEqual(expected);
    expect(shapeOf(mergeConversationProjections(projectSessionConversation(entries, entries.at(-1)?.id ?? null), reduceConversation(approved))), "merged").toEqual(expected);
  });
});
