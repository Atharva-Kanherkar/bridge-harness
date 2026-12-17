import { beforeEach, describe, expect, it } from "vitest";
import type { Session, SessionStatus, Workspace } from "../types";
import { HIDDEN_SESSION_KINDS as PROTOCOL_HIDDEN_SESSION_KINDS } from "../protocol/generated/protocol";
import { buildProjectTree, placeNames } from "../projectTree";
import { chatBucket, chatGroupKey, chatName, chatRanks, importedSubagents, moveWithin, splitPinned, isWorkerSession, liveAgentSessions, HIDDEN_SESSION_KINDS, BRIEFING_SESSION_KIND, EXTRACTION_SESSION_KIND, EVALUATION_SESSION_KIND, CONSOLIDATION_SESSION_KIND, CONNECTOR_SESSION_KIND, CHAT_SEARCH_SESSION_KIND, WORKFLOW_SESSION_KIND, WORKFLOW_DRAFT_SESSION_KIND, CHAT_VIEW_KEY, DEFAULT_CHAT_VIEW, agentOptions, chatListTime, chatTimestamp, dayLabel, filterChats, groupChats, isHiddenSession, readChatView, statusBucket, visibleChats, visibleTreeKeys, writeChatView, SUGGESTION_SESSION_KIND } from "./sidebarChats";

const chat = (id: string, overrides: Partial<Session> = {}): Session => ({
  id,
  workspaceId: null,
  harness: "codex",
  label: id,
  title: null,
  model: null,
  status: "idle" as SessionStatus,
  startedAt: "2026-08-19T09:00:00Z",
  endedAt: null,
  contextPercent: null,
  usagePercent: null,
  metricSource: "reported",
  restorationMode: "fresh",
  continuationFidelity: "native",
  kind: "chat",
  ...overrides,
} as Session);

const workspace = (id: string, title: string): Workspace => ({ id, title, status: "ready", dirtyFiles: 0 } as Workspace);

/** Local noon, so a day bucket never straddles a boundary because of the offset. */
const at = (year: number, month: number, day: number, hour = 12) =>
  new Date(year, month - 1, day, hour).toISOString();

const NOW = new Date(2026, 7, 19, 16, 0).getTime(); // 19 Aug 2026, local

describe("dayLabel", () => {
  it("names today and yesterday", () => {
    expect(dayLabel(NOW, NOW)).toBe("Today");
    expect(dayLabel(new Date(2026, 7, 18, 23, 30).getTime(), NOW)).toBe("Yesterday");
  });

  it("dates earlier days, adding the year only when it differs", () => {
    expect(dayLabel(new Date(2026, 7, 17, 9).getTime(), NOW)).toBe("Aug 17");
    expect(dayLabel(new Date(2025, 7, 17, 9).getTime(), NOW)).toBe("Aug 17, 2025");
  });

  it("still says yesterday across a spring-forward boundary", () => {
    // US spring forward 2026: 8 March. The 8th is 23 hours after the 7th, so a
    // fixed 86_400_000 subtraction would mislabel it.
    const now = new Date(2026, 2, 8, 12).getTime();
    expect(dayLabel(new Date(2026, 2, 7, 12).getTime(), now)).toBe("Yesterday");
  });
});

describe("chatTimestamp", () => {
  it("prefers startedAt, falls back to endedAt, and rejects nonsense", () => {
    expect(chatTimestamp(chat("a", { startedAt: at(2026, 8, 18) }))).toBe(Date.parse(at(2026, 8, 18)));
    expect(chatTimestamp(chat("b", { startedAt: null, endedAt: at(2026, 8, 17) }))).toBe(Date.parse(at(2026, 8, 17)));
    expect(chatTimestamp(chat("c", { startedAt: null, endedAt: null }))).toBeNull();
    expect(chatTimestamp(chat("d", { startedAt: "not a date" }))).toBeNull();
  });
});

describe("chatListTime", () => {
  const now = Date.parse("2026-08-19T16:00:00Z");

  it("buckets compact ages at the edges", () => {
    expect(chatListTime(now - 1_000, now)).toBe("now");
    expect(chatListTime(now - 4 * 60_000, now)).toBe("4m");
    expect(chatListTime(now - 2 * 3_600_000, now)).toBe("2h");
    expect(chatListTime(now - 3 * 86_400_000, now)).toBe("3d");
  });

  it("omits a missing or invalid timestamp so the row can stay quiet", () => {
    expect(chatListTime(null, now)).toBeNull();
    expect(chatListTime(Number.NaN, now)).toBeNull();
  });
});

describe("statusBucket", () => {
  it("maps lifecycle states onto the four filter buckets", () => {
    expect(statusBucket("working")).toBe("active");
    expect(statusBucket("warm")).toBe("active");
    expect(statusBucket("resuming")).toBe("active");
    expect(statusBucket("waiting")).toBe("waiting");
    expect(statusBucket("failed")).toBe("failed");
    expect(statusBucket("completed")).toBe("idle");
    expect(statusBucket("cancelled")).toBe("idle");
  });
});

describe("groupChats by date", () => {
  const chats = [
    chat("old", { startedAt: at(2026, 8, 17) }),
    chat("today-early", { startedAt: at(2026, 8, 19, 9) }),
    chat("yesterday", { startedAt: at(2026, 8, 18) }),
    chat("today-late", { startedAt: at(2026, 8, 19, 15) }),
  ];

  it("orders days newest first and chats newest first inside a day", () => {
    const groups = groupChats(chats, { groupBy: "date", sortBy: "recency", now: NOW });
    expect(groups.map(group => group.label)).toEqual(["Today", "Yesterday", "Aug 17"]);
    expect(groups[0].chats.map(item => item.id)).toEqual(["today-late", "today-early"]);
  });

  it("sinks an undated chat into a trailing Earlier group", () => {
    const groups = groupChats([...chats, chat("undated", { startedAt: null, endedAt: null })], {
      groupBy: "date",
      sortBy: "recency",
      now: NOW,
    });
    expect(groups.at(-1)).toMatchObject({ label: "Earlier" });
    expect(groups.at(-1)!.chats.map(item => item.id)).toEqual(["undated"]);
  });
});

describe("groupChats by project", () => {
  const workspaces = [workspace("ws-a", "harness"), workspace("ws-b", "agentclash"), workspace("ws-c", "unused")];
  const chats = [
    chat("a1", { workspaceId: "ws-a", startedAt: at(2026, 8, 19) }),
    chat("b1", { workspaceId: "ws-b", startedAt: at(2026, 8, 18) }),
    chat("loose", { workspaceId: null, startedAt: at(2026, 8, 19, 15) }),
  ];

  it("labels groups from workspace titles and trails the unassigned ones", () => {
    const groups = groupChats(chats, { groupBy: "project", sortBy: "recency", workspaces, now: NOW });
    expect(groups.map(group => group.label)).toEqual(["harness", "agentclash", "No project"]);
  });

  it("omits a workspace with no matching chat", () => {
    const groups = groupChats(chats, { groupBy: "project", sortBy: "recency", workspaces, now: NOW });
    expect(groups.map(group => group.label)).not.toContain("unused");
  });

  it("orders project groups alphabetically when sorting by name", () => {
    const groups = groupChats(chats, { groupBy: "project", sortBy: "name", workspaces, now: NOW });
    expect(groups.map(group => group.label)).toEqual(["agentclash", "harness", "No project"]);
  });
});

describe("groupChats by agent and status", () => {
  const chats = [
    chat("c1", { harness: "codex" }),
    chat("c2", { harness: "codex" }),
    chat("o1", { harness: "opencode" }),
    chat("k1", { harness: "claude" }),
  ];

  it("puts the busiest harness first", () => {
    const groups = groupChats(chats, { groupBy: "agent", sortBy: "recency", now: NOW });
    expect(groups.map(group => `${group.label}:${group.chats.length}`)).toEqual(["Codex:2", "Claude:1", "OpenCode:1"]);
  });

  it("keeps status buckets in a fixed order and drops empty ones", () => {
    const groups = groupChats(
      [
        chat("i", { status: "completed" }),
        chat("f", { status: "failed" }),
        chat("w", { status: "waiting" }),
        chat("a", { status: "warm" }),
      ],
      { groupBy: "status", sortBy: "recency", now: NOW },
    );
    expect(groups.map(group => group.label)).toEqual(["Active", "Waiting on you", "Failed", "Idle"]);
    expect(groups[0].chats[0].id).toBe("a");
  });
});

describe("groupChats ordering and none", () => {
  it("returns a single unlabelled group for none", () => {
    const groups = groupChats([chat("a"), chat("b")], { groupBy: "none", sortBy: "recency", now: NOW });
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("");
  });

  it("sorts by name on title, falling back to label", () => {
    const groups = groupChats(
      [chat("z", { title: "Zebra" }), chat("mid-label"), chat("a", { title: "Apple" })],
      { groupBy: "none", sortBy: "name", now: NOW },
    );
    expect(groups[0].chats.map(item => item.title ?? item.label)).toEqual(["Apple", "mid-label", "Zebra"]);
  });
});

describe("filterChats", () => {
  const chats = [
    chat("a", { title: "Policy engine budget", harness: "codex", model: "gpt-5.6-sol", status: "working" }),
    chat("b", { title: "Markdown tables", harness: "opencode", model: "qwen3.7-plus", status: "waiting" }),
    chat("c", { title: "Router docs", harness: "claude", model: "opus", status: "failed" }),
  ];

  it("matches title, label, harness label and model case-insensitively", () => {
    expect(filterChats(chats, { query: "POLICY" }).map(item => item.id)).toEqual(["a"]);
    expect(filterChats(chats, { query: "opencode" }).map(item => item.id)).toEqual(["b"]);
    expect(filterChats(chats, { query: "opus" }).map(item => item.id)).toEqual(["c"]);
    expect(filterChats(chats, { query: "b" }).map(item => item.id)).toEqual(["a", "b"]);
  });

  it("matches a chat on its project name when a resolver is supplied", () => {
    const inProject = chat("p", { title: "Token cost report", workspaceId: "ws-1" });
    const resolver = (id: string | null | undefined) => (id === "ws-1" ? "agentclash" : undefined);
    expect(filterChats([...chats, inProject], { query: "agentclash", workspaceTitle: resolver }).map(item => item.id)).toEqual(["p"]);
    // Without the resolver the project name is simply not searchable.
    expect(filterChats([...chats, inProject], { query: "agentclash" })).toEqual([]);
  });

  it("matches the detail only a longer rung of the title ladder carries", () => {
    const laddered = chat("l", {
      title: "SQLite WAL growth",
      titleLadder: ["WAL", "SQLite WAL growth", "Why the SQLite WAL keeps growing in bridged"],
    });
    expect(filterChats([...chats, laddered], { query: "bridged" }).map(item => item.id)).toEqual(["l"]);
  });

  it("treats a blank query as no query", () => {
    expect(filterChats(chats, { query: "   " })).toHaveLength(3);
    expect(filterChats(chats)).toHaveLength(3);
  });

  it("filters by status bucket and by agent, and composes the two", () => {
    expect(filterChats(chats, { status: "active" }).map(item => item.id)).toEqual(["a"]);
    expect(filterChats(chats, { status: "failed" }).map(item => item.id)).toEqual(["c"]);
    expect(filterChats(chats, { agent: "opencode" }).map(item => item.id)).toEqual(["b"]);
    expect(filterChats(chats, { status: "active", agent: "opencode" })).toEqual([]);
  });
});

describe("agentOptions", () => {
  it("lists each harness once, alphabetically by label", () => {
    const options = agentOptions([chat("a", { harness: "opencode" }), chat("b", { harness: "codex" }), chat("c", { harness: "codex" })]);
    expect(options).toEqual([
      { id: "codex", label: "Codex" },
      { id: "opencode", label: "OpenCode" },
    ]);
  });
});

describe("chat view persistence", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => store.clear(),
      },
    });
  });

  it("defaults on empty storage and round-trips a written view", () => {
    expect(readChatView()).toEqual(DEFAULT_CHAT_VIEW);
    writeChatView({ status: "failed", agent: "claude", groupBy: "project", sortBy: "name" });
    expect(readChatView()).toEqual({ status: "failed", agent: "claude", groupBy: "project", sortBy: "name" });
  });

  it("round-trips the manual sort", () => {
    writeChatView({ ...DEFAULT_CHAT_VIEW, sortBy: "manual" });
    expect(readChatView().sortBy).toBe("manual");
  });

  it("falls back per field on an unknown value", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "bogus", agent: "codex", groupBy: "nope", sortBy: "name" }));
    expect(readChatView()).toEqual({ status: "all", agent: "codex", groupBy: "project", sortBy: "name" });
  });

  it("falls back wholesale on unparseable storage", () => {
    localStorage.setItem(CHAT_VIEW_KEY, "{not json");
    expect(readChatView()).toEqual(DEFAULT_CHAT_VIEW);
  });

  it("defaults groupBy to project", () => {
    expect(DEFAULT_CHAT_VIEW.groupBy).toBe("project");
  });
});

describe("hidden sessions", () => {
  const chat = (id: string, kind: string | null = null): Session =>
    ({ id, workspaceId: null, harness: "codex", label: id, title: id, status: "idle", kind } as unknown as Session);

  it("hides every run Bridge does for itself, and nothing else", () => {
    expect(HIDDEN_SESSION_KINDS).toBe(PROTOCOL_HIDDEN_SESSION_KINDS);
    expect(isHiddenSession(chat("a", BRIEFING_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("s", SUGGESTION_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("x", EXTRACTION_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("e", EVALUATION_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("c", CONSOLIDATION_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("r", CONNECTOR_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("q", CHAT_SEARCH_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("w", WORKFLOW_SESSION_KIND))).toBe(true);
    expect(isHiddenSession(chat("d", WORKFLOW_DRAFT_SESSION_KIND))).toBe(true);
    for (const kind of PROTOCOL_HIDDEN_SESSION_KINDS) {
      expect(isHiddenSession(chat(`hidden-${kind}`, kind))).toBe(true);
    }
    for (const kind of [null, "orchestrator", "chat", "worker", "harness_subagent", "imported", "direct"]) {
      expect(isHiddenSession(chat("b", kind))).toBe(false);
    }
  });

  it("produces the exact same sidebar groups with or without hidden background runs in state", () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    const workspaces = [{ id: "ws-1", title: "Bridge" }] as Workspace[];
    const visibleFixture: Session[] = [
      { ...chat("chat-1", "orchestrator"), workspaceId: "ws-1", status: "ready", startedAt: "2026-11-29T11:00:00Z" },
      { ...chat("worker-1", "worker"), workspaceId: "ws-1", parentSessionId: "chat-1", status: "working", startedAt: "2026-11-29T11:05:00Z" },
      { ...chat("sub-1", "imported"), workspaceId: "ws-1", parentSessionId: "chat-1", status: "completed", startedAt: "2026-11-29T11:06:00Z" },
      { ...chat("chat-2", "direct"), workspaceId: null, status: "idle", startedAt: "2026-11-28T10:00:00Z" },
    ];
    const hiddenFixture: Session[] = PROTOCOL_HIDDEN_SESSION_KINDS.map((kind, i) => ({
      ...chat(`hidden-${kind}`, kind),
      workspaceId: i % 2 === 0 ? "ws-1" : null,
      status: "working",
      startedAt: "2026-11-29T11:59:00Z",
    }));

    const fromCleanState = visibleChats(visibleFixture);
    const fromFullState = visibleChats([...visibleFixture, ...hiddenFixture]);
    expect(fromFullState).toEqual(fromCleanState);

    const topClean = fromCleanState.filter(s => !s.parentSessionId);
    const topFull = fromFullState.filter(s => !s.parentSessionId);
    const liveClean = liveAgentSessions(fromCleanState);
    const liveFull = liveAgentSessions(fromFullState);
    expect([...liveFull.entries()]).toEqual([...liveClean.entries()]);
    expect(liveClean.get("chat-1")).toEqual(["worker-1"]);
    expect(importedSubagents(fromFullState).get("chat-1")?.map(row => row.chat.id)).toEqual(["sub-1"]);

    const groupedClean = groupChats(topClean, { groupBy: "project", sortBy: "recency", workspaces, now, liveAgents: liveClean });
    const groupedFull = groupChats(topFull, { groupBy: "project", sortBy: "recency", workspaces, now, liveAgents: liveFull });
    expect(groupedFull).toEqual(groupedClean);
    expect(groupedClean.map(g => ({ key: g.key, ids: g.chats.map(c => c.id) }))).toEqual([
      { key: "ws-1", ids: ["chat-1"] },
      { key: "__no_project__", ids: ["chat-2"] },
    ]);
  });

  it("filters hidden sessions out of a list without disturbing the order of the rest", () => {
    const chats = [
      chat("first"),
      chat("briefing-1", BRIEFING_SESSION_KIND),
      chat("second", "orchestrator"),
      chat("suggestion-1", SUGGESTION_SESSION_KIND),
      chat("third"),
    ];
    expect(visibleChats(chats).map(item => item.id)).toEqual(["first", "second", "third"]);
  });

  it("keeps a briefing session out of every surface that filters through here", () => {
    // The contract named `a_briefing_session_is_hidden_from_every_surface`, and this is
    // it: the rail, Agent Fleet and default selection all read the list this
    // predicate produces, so one assertion covers all three. Review caught that the
    // name existed in the contract and nowhere else.
    const briefing = chat("briefing-1", BRIEFING_SESSION_KIND);
    const chats = [chat("plain"), briefing, chat("orchestrated", "orchestrator")];
    const visible = visibleChats(chats);
    expect(visible).not.toContain(briefing);
    expect(visible.map(item => item.id)).toEqual(["plain", "orchestrated"]);
  });

  it("names the same kinds the backend does", () => {
    // The Rust side owns these literals; if they ever diverge, a hidden session
    // becomes visible in the rail, which is the one place it must never appear.
    expect(BRIEFING_SESSION_KIND).toBe("briefing");
    expect(SUGGESTION_SESSION_KIND).toBe("suggestion");
    expect(EVALUATION_SESSION_KIND).toBe("outcome_evaluation");
    expect(CONSOLIDATION_SESSION_KIND).toBe("consolidation");
  });
});

describe("live agents under an idle chat", () => {
  const root = chat("root", { status: "ready" as SessionStatus });
  const worker = (id: string, parentSessionId: string, status: SessionStatus) => chat(id, { kind: "worker", parentSessionId, status });

  it("counts live descendants toward the chat at the top of the tree", () => {
    const live = liveAgentSessions([
      root,
      worker("w1", "root", "working" as SessionStatus),
      worker("w2", "root", "waiting" as SessionStatus),
      worker("w3", "w1", "working" as SessionStatus),
      worker("w4", "root", "ready" as SessionStatus),
      worker("w5", "root", "stopped" as SessionStatus),
    ]);
    expect(live.get("root")).toEqual(["w1", "w2", "w3"]);
    expect(live.has("w1")).toBe(false);
  });

  it("moves an idle chat into Active while its agents run, and nowhere else", () => {
    const live = liveAgentSessions([root, worker("w1", "root", "working" as SessionStatus)]);
    expect(chatBucket(root, live)).toBe("active");
    expect(chatBucket(root, new Map())).toBe("idle");
    expect(chatBucket(chat("asking", { status: "waiting" as SessionStatus }), new Map([["asking", ["w9"]]]))).toBe("waiting");
    expect(filterChats([root, chat("quiet")], { status: "active", liveAgents: live }).map(item => item.id)).toEqual(["root"]);
    expect(groupChats([root], { groupBy: "status", sortBy: "recency", now: NOW, liveAgents: live }).map(group => group.key)).toEqual(["active"]);
  });

  it("clears as soon as the last agent settles", () => {
    expect(liveAgentSessions([root, worker("w1", "root", "completed" as SessionStatus)]).size).toBe(0);
  });
});

describe("chatName", () => {
  it("names an untitled chat still wearing a placeholder label New chat", () => {
    for (const label of ["Orchestrator", "Bridge orchestrator", "New chat", "Chat"]) expect(chatName({ title: null, label })).toBe("New chat");
  });

  it("keeps a real title, and a real label", () => {
    expect(chatName({ title: "Fix auth", label: "Orchestrator" })).toBe("Fix auth");
    expect(chatName({ title: null, label: "Release notes" })).toBe("Release notes");
  });
});

describe("importedSubagents", () => {
  const imported = (id: string, parent: string | null, startedAt: string) => chat(id, { kind: "imported", parentSessionId: parent, startedAt });

  it("lists imported subagents under the chat at the top of their tree, in tree order", () => {
    const sessions = [
      imported("root", null, "2026-11-01T10:00:00Z"),
      imported("late", "root", "2026-11-01T10:09:00Z"),
      imported("early", "root", "2026-11-01T10:01:00Z"),
      imported("nested", "early", "2026-11-01T10:02:00Z"),
      imported("other", null, "2026-11-01T11:00:00Z"),
    ];

    const grouped = importedSubagents(sessions);

    expect([...grouped.keys()]).toEqual(["root"]);
    expect(grouped.get("root")!.map(row => [row.chat.id, row.depth])).toEqual([["early", 1], ["nested", 2], ["late", 1]]);
  });

  it("leaves Bridge's own workers and orphans out", () => {
    const sessions = [
      chat("live", { kind: "direct" }),
      chat("worker", { kind: "worker", parentSessionId: "live" }),
      imported("joined", "live", "2026-11-01T10:00:00Z"),
      imported("orphan", "gone", "2026-11-01T10:00:00Z"),
    ];

    const grouped = importedSubagents(sessions);

    expect(grouped.get("live")!.map(row => row.chat.id)).toEqual(["joined"]);
    expect([...grouped.values()].flat().some(row => row.chat.id === "orphan" || row.chat.id === "worker")).toBe(false);
  });
});

describe("isWorkerSession", () => {
  it("steers Bridge's own workers, never an imported subagent", () => {
    expect(isWorkerSession(chat("w", { kind: "worker", parentSessionId: "p" }))).toBe(true);
    expect(isWorkerSession(chat("i", { kind: "imported", parentSessionId: "p" }))).toBe(false);
    expect(isWorkerSession(chat("top", { kind: "imported" }))).toBe(false);
    expect(isWorkerSession(undefined)).toBe(false);
  });
});


describe("manual order", () => {
  const workspaces = [workspace("w1", "Alpha"), workspace("w2", "Beta")];
  const chats = [
    chat("old", { workspaceId: "w1", startedAt: at(2026, 8, 10) }),
    chat("mid", { workspaceId: "w1", startedAt: at(2026, 8, 12) }),
    chat("new", { workspaceId: "w1", startedAt: at(2026, 8, 18) }),
    chat("newest", { workspaceId: "w1", startedAt: at(2026, 8, 19) }),
    chat("other", { workspaceId: "w2", startedAt: at(2026, 8, 15) }),
  ];
  const ids = (groups: { chats: Session[] }[]) => groups.map(group => group.chats.map(item => item.id));

  it("lists chats never arranged first, newest first, then the arranged ones in their order", () => {
    const groups = groupChats(chats, { groupBy: "project", sortBy: "manual", workspaces, now: NOW, ranks: chatRanks(["old", "mid", "other"]) });
    expect(ids(groups)).toEqual([["newest", "new", "old", "mid"], ["other"]]);
  });

  it("orders project groups by their newest chat, as recency does", () => {
    const groups = groupChats(chats, { groupBy: "project", sortBy: "manual", workspaces, now: NOW, ranks: chatRanks(["other"]) });
    expect(groups.map(group => group.label)).toEqual(["Alpha", "Beta"]);
  });

  it("reads as recency when nothing was arranged, and ignores ranks under other sorts", () => {
    const manual = groupChats(chats, { groupBy: "none", sortBy: "manual", now: NOW });
    const recency = groupChats(chats, { groupBy: "none", sortBy: "recency", now: NOW, ranks: chatRanks(["old"]) });
    expect(ids(manual)).toEqual(ids(groupChats(chats, { groupBy: "none", sortBy: "recency", now: NOW })));
    expect(ids(recency)[0][0]).toBe("newest");
  });

  it("files every chat under the key its group carries, for every grouping", () => {
    const live = new Map([["old", ["worker"]]]);
    const mixed = [...chats, chat("loose", { workspaceId: null, harness: "claude", status: "failed" as SessionStatus }), chat("undated", { startedAt: null })];
    for (const groupBy of ["date", "project", "agent", "status", "none"] as const) {
      for (const group of groupChats(mixed, { groupBy, sortBy: "recency", workspaces, now: NOW, liveAgents: live })) {
        for (const item of group.chats) expect(chatGroupKey(item, groupBy, live), `${groupBy} ${item.id}`).toBe(group.key);
      }
    }
  });
});

describe("splitPinned", () => {
  const chats = [chat("a"), chat("b"), chat("c")];

  it("returns pinned chats in pin order and leaves them out of the rest", () => {
    const { pinned, rest } = splitPinned(chats, ["c", "a"]);
    expect(pinned.map(item => item.id)).toEqual(["c", "a"]);
    expect(rest.map(item => item.id)).toEqual(["b"]);
  });

  it("skips ids the list does not hold, and a repeated id", () => {
    const { pinned, rest } = splitPinned(chats, ["gone", "b", "b"]);
    expect(pinned.map(item => item.id)).toEqual(["b"]);
    expect(rest.map(item => item.id)).toEqual(["a", "c"]);
  });
});

describe("moveWithin", () => {
  it("moves an id to a place, clamped to the list", () => {
    expect(moveWithin(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveWithin(["a", "b", "c", "d"], "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveWithin(["a", "b", "c"], "a", 99)).toEqual(["b", "c", "a"]);
    expect(moveWithin(["a", "b", "c"], "c", -4)).toEqual(["c", "a", "b"]);
  });

  it("leaves the list alone for an id it does not hold", () => {
    expect(moveWithin(["a", "b"], "z", 0)).toEqual(["a", "b"]);
  });
});

describe("the project tree under a search or filter", () => {
  const project = (id: string) => ({ id, name: id, path: `/code/${id}`, createdAt: "2026-01-01T00:00:00Z" });
  const checkout = (id: string, projectId: string | null, branch: string | null = null) =>
    ({ ...workspace(id, id), projectId, path: `/code/wt/${id}`, branch } as Workspace);
  // Work › Apps › web-app (two checkouts); Personal › notes; api at the top.
  const tree = buildProjectTree({
    layout: {
      groups: [
        { id: "work", name: "Work", parentId: null, position: 0, collapsed: true, color: null },
        { id: "apps", name: "Apps", parentId: "work", position: 0, collapsed: true, color: null },
        { id: "personal", name: "Personal", parentId: null, position: 1, collapsed: false, color: null },
      ],
      places: [
        { item: { kind: "project", id: "web-app" }, groupId: "apps", position: 0, collapsed: false },
        { item: { kind: "workspace", id: "notes" }, groupId: "personal", position: 0, collapsed: false },
      ],
    },
    projects: [project("web-app"), project("api")],
    workspaces: [checkout("web-main", "web-app", "main"), checkout("web-feature", "web-app", "feat/login"), checkout("api-main", "api"), checkout("notes", null)],
  });
  const none = () => 0;

  it("leads only to workspaces that still list a chat", () => {
    const shown = visibleTreeKeys(tree, id => (id === "web-feature" ? 1 : 0), "");
    expect([...shown].sort()).toEqual(["group:apps", "group:work", "project:web-app", "workspace:web-feature"]);
  });

  it("shows a row whose name matches with everything under it, and the rows above it", () => {
    expect([...visibleTreeKeys(tree, none, "apps")].sort())
      .toEqual(["group:apps", "group:work", "project:web-app", "workspace:web-feature", "workspace:web-main"]);
    expect([...visibleTreeKeys(tree, none, "personal")].sort()).toEqual(["group:personal", "workspace:notes"]);
  });

  it("finds a checkout by its branch", () => {
    expect(visibleTreeKeys(tree, none, "feat/login").has("workspace:web-feature")).toBe(true);
    expect(visibleTreeKeys(tree, none, "feat/login").has("workspace:web-main")).toBe(false);
  });

  it("finds a chat by the group and project its workspace sits in", () => {
    const names = placeNames(tree);
    const resolver = (id: string | null | undefined) => (id ? names.get(id) : undefined);
    const chats = [chat("in-web", { title: "Login form", workspaceId: "web-feature" }), chat("in-api", { title: "Rate limits", workspaceId: "api-main" })];
    expect(filterChats(chats, { query: "work", workspaceTitle: resolver }).map(item => item.id)).toEqual(["in-web"]);
    expect(filterChats(chats, { query: "web-app", workspaceTitle: resolver }).map(item => item.id)).toEqual(["in-web"]);
    expect(filterChats(chats, { query: "api", workspaceTitle: resolver }).map(item => item.id)).toEqual(["in-api"]);
  });
});
