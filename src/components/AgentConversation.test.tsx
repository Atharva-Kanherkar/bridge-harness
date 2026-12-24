// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import * as conversation from "../conversation";
import { bridgeApi } from "../api";
import { AgentConversation } from "./AgentConversation";
import { asWireKind } from "../transcript/wire";
import { formatReplyPrompt } from "../replyTo";
import { durableEntriesFrom, harnessStream } from "../transcript/golden";
import type { AgentEvent, CompletionSummary, Session, SessionEntry, WorkerRuntimeRecord } from "../types";

const session: Session = { id: "s", workspaceId: "w", harness: "codex", label: "Orchestrator", status: "working", startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh", continuationFidelity: "native", kind: "orchestrator" };
const event = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({ id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: null, role: null, status: null, title: null, text: null, data: {}, providerMeta: {}, createdAt: "now", ...overrides });
const completion = (verdict: CompletionSummary["verdict"]): CompletionSummary => ({ attemptId:"a",contractId:"c",verdict,repository:{head:"abcdef1234567890",dirtyDigest:"clean"},passedRequired:0,totalRequired:1,markdownCommitted:false,waiverReason:verdict === "waived" ? "Accepted risk" : null,checks:[{checkId:"gate",kind:"deterministic",required:true,status:verdict === "verified" ? "passed" : verdict === "changes_requested" ? "failed" : verdict === "superseded" ? "stale" : verdict === "waived" ? "skipped" : "pending",executor:"bridge.shell",command:"bun test",verifierFamily:null,detail:null,outputDigest:verdict === "verified" ? "digest" : null,artifactRefs:[]}] });

describe("AgentConversation", () => {
  it("gives an attached picture its final size before it has decoded", () => {
    const size = (value: number) => [value >>> 24, value >>> 16, value >>> 8, value].map(byte => byte & 255);
    const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...size(13), 0x49, 0x48, 0x44, 0x52, ...size(640), ...size(360), 8, 2, 0, 0, 0];
    const attachments = [
      { dataUri: `data:image/png;base64,${btoa(String.fromCharCode(...head))}` },
      { dataUri: "data:image/svg+xml;utf8,<svg/>" },
    ];
    const html = renderToStaticMarkup(<AgentConversation session={session} events={[event(1, "user.message", { role: "user", status: "completed", text: "Look", data: { attachments } })]} onResolve={() => undefined} />);
    expect(html).toMatch(/<img[^>]*alt="Attached image 1"[^>]*width="284.44" height="160"/);
    expect(html).toMatch(/<img[^>]*alt="Attached image 2"[^>]*class="[^"]*max-h-40/);
  });

  it("offers a banked reset on the user's Codex limit wall, never on a worker or read-only transcript", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const now = Math.floor(Date.now() / 1000);
    const empty = { tokens: { status: "unavailable" as const }, costMicrousd: { status: "unavailable" as const }, models: [] };
    const get = vi.spyOn(bridgeApi, "getProviderUsageOverviews").mockResolvedValue({
      schemaVersion: 1, generatedAt: now, providers: [{
        schemaVersion: 1, generatedAt: now, provider: "codex", account: "a@example.test", observedAt: now,
        coverage: "test", windows: [], today: empty, month: empty, error: null,
        resetCredits: { availableCount: 1, detailsKnown: false, credits: [], nextExpiresAt: null },
      }],
    });
    const listen = vi.spyOn(bridgeApi, "onProviderUsageOverviews").mockResolvedValue(() => undefined);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const limit = event(1, "error", { itemId: "limit", status: "failed", text: "You've hit your usage limit." });
    try {
      await act(async () => root.render(<AgentConversation session={{ ...session, kind: "chat" }} events={[limit]} onResolve={() => undefined} />));
      expect(host.textContent).toContain("1 reset banked");
      expect(host.textContent).toContain("Use reset");
      expect(get).toHaveBeenCalledTimes(1);
      await act(async () => root.render(<AgentConversation session={{ ...session, kind: "worker" }} events={[limit]} onResolve={() => undefined} />));
      expect(host.textContent).not.toContain("Use reset");
      await act(async () => root.render(<AgentConversation session={{ ...session, kind: "chat" }} events={[limit]} onResolve={() => undefined} readOnly />));
      expect(host.textContent).not.toContain("Use reset");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      get.mockRestore();
      listen.mockRestore();
    }
  });
  it("offers retry and edit on the error a failed turn ended on, and nowhere else", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const chat: Session = { ...session, kind: "chat", status: "idle" };
    const sentAt = "2026-11-11T05:00:00.000Z";
    const ask = event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "/rimo-bug-hunt pls use it now.", createdAt: sentAt });
    const failure = event(2, "error", { itemId: "e1", status: "failed", text: "Insufficient credits. Add more at https://example.test/billing" });
    const onRetryTurn = vi.fn();
    const onEditTurn = vi.fn();
    const buttons = () => [...host.querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
    const render = (props: Partial<React.ComponentProps<typeof AgentConversation>> = {}) => act(async () => root.render(
      <AgentConversation session={chat} events={[ask, failure]} onResolve={() => undefined} onRetryTurn={onRetryTurn} onEditTurn={onEditTurn} {...props} />,
    ));
    try {
      await render();
      expect(buttons()).toEqual(expect.arrayContaining(["Retry the same message", "Edit in composer"]));
      const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      await act(async () => button("Retry the same message").click());
      expect(onRetryTurn).toHaveBeenCalledWith(expect.objectContaining({ role: "user", text: "/rimo-bug-hunt pls use it now." }));
      await act(async () => button("Edit in composer").click());
      expect(onEditTurn).toHaveBeenCalledWith(expect.objectContaining({ role: "user", text: "/rimo-bug-hunt pls use it now." }));

      // The chat moved past the failure: an answer, or a newer message.
      const answer = event(3, "message.completed", { itemId: "a1", role: "assistant", status: "completed", text: "Recovered." });
      await render({ events: [ask, failure, answer] });
      expect(buttons()).not.toContain("Retry the same message");
      await render({ events: [ask, failure, event(3, "message.completed", { itemId: "u2", role: "user", status: "completed", text: "again" })] });
      expect(buttons()).not.toContain("Retry the same message");

      // Still running, a resend already on its way, or a history nobody can send to.
      await render({ working: true });
      expect(buttons()).not.toContain("Retry the same message");
      await render({ pendingMessages: [{ text: "/rimo-bug-hunt pls use it now.", after: Date.parse(sentAt) }] });
      expect(buttons()).not.toContain("Retry the same message");
      await render({ readOnly: true });
      expect(buttons()).not.toContain("Retry the same message");
      expect(buttons()).not.toContain("Edit in composer");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
  // The app shell is select-none, so a double click on empty canvas paints
  // nothing. What was said opts back in; the controls around it do not.
  it("lets people select what was said, but not the chrome around it", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    host.className = "select-none";
    document.body.append(host);
    const root = createRoot(host);
    const chat: Session = { ...session, kind: "chat", status: "idle" };
    const ask = event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "Find the flaky test" });
    const answer = event(2, "message.completed", { itemId: "a1", role: "assistant", status: "completed", text: "The **retry** loop races the timer." });
    const failure = event(3, "error", { itemId: "e1", status: "failed", text: "Insufficient credits. Add more at https://example.test/billing" });
    const selectable = (el: Element) => el.closest(".select-none, .select-text")?.classList.contains("select-text") === true;
    // The innermost element holding the text, even when markup splits it.
    const leaf = (text: string) => [...host.querySelectorAll("*")].find(el => el.textContent?.includes(text) && ![...el.children].some(child => child.textContent?.includes(text)));
    try {
      await act(async () => root.render(<AgentConversation session={chat} events={[ask, answer, failure]} onResolve={() => undefined} onRetryTurn={() => undefined} onEditTurn={() => undefined} />));
      const userText = leaf("Find the flaky test");
      const replyText = leaf("races the timer");
      expect(userText).toBeDefined();
      expect(replyText).toBeDefined();
      expect(selectable(userText!)).toBe(true);
      expect(selectable(replyText!)).toBe(true);
      const alert = host.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      for (const p of alert!.querySelectorAll("p")) expect(selectable(p)).toBe(true);
      // Every control stays out of a selection: copy, reply, retry, edit.
      const buttons = [...host.querySelectorAll("button")];
      expect(buttons.map(button => button.getAttribute("aria-label"))).toEqual(expect.arrayContaining(["Retry the same message", "Edit in composer"]));
      for (const button of buttons) expect(selectable(button), button.getAttribute("aria-label") ?? button.textContent ?? "").toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
  it("shows a window sent without words by name, while sending and once stored", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const chat: Session = { ...session, kind: "chat", status: "idle" };
    const names = () => [...host.querySelectorAll("[data-attached-window]")].map(row => row.textContent);
    try {
      await act(async () => root.render(<AgentConversation session={chat} events={[]} pendingMessages={[{ text: "", after: 0, windows: ["Safari · Docs"] }]} onResolve={() => undefined} />));
      expect(names()).toEqual(["Safari · Docs"]);
      const stored = event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "", data: { windows: [{ appName: "Safari", windowTitle: "Docs" }] } });
      await act(async () => root.render(<AgentConversation session={chat} events={[stored]} pendingMessages={[]} onResolve={() => undefined} />));
      expect(names()).toEqual(["Safari · Docs"]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
  it("folds a long sent prompt, leaves the rest of its bubble showing, and copies all of it", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    // jsdom has no layout: a line of text is 25px, and a folded box shows 8.
    const drawn = (el: HTMLElement) => (el.textContent ?? "").split("\n").length;
    const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return drawn(this) * 25; });
    const shown = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return (this.classList.contains("line-clamp-8") ? Math.min(drawn(this), 8) : drawn(this)) * 25; });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const chat: Session = { ...session, kind: "chat", status: "idle" };
    const long = (name: string) => Array.from({ length: 12 }, (_, index) => `${name} line ${index + 1}`).join("\n");
    const ask = (id: number, text: string, data = {}) => event(id, "message.completed", { itemId: `u${id}`, role: "user", status: "completed", text, data });
    const reply = formatReplyPrompt({ entryId: "e1", excerpt: "The answer." }, long("reply"));
    const toggles = () => [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].filter(button => /^Show (more|less)$/.test(button.textContent ?? ""));
    const folded = () => [...host.querySelectorAll<HTMLElement>(".line-clamp-8")].filter(el => el.hasAttribute("data-clamped")).map(el => el.textContent);
    try {
      await act(async () => root.render(<AgentConversation session={chat} events={[ask(1, long("first"), { attachments: [{ dataUri: "data:image/png;base64,AA==" }] }), ask(2, "short"), ask(3, reply)]} pendingMessages={[{ text: long("sending"), after: 0 }]} onResolve={() => undefined} />));
      // Every long prompt, the one still sending too, and never the short one.
      expect(folded()).toEqual([long("first"), long("reply"), long("sending")]);
      expect(toggles().map(button => button.textContent)).toEqual(["Show more", "Show more", "Show more"]);
      // Nothing but the person's own words is inside the fold.
      expect(host.querySelector("[data-reply-card]")!.closest(".line-clamp-8")).toBeNull();
      expect(host.querySelector("img")!.closest(".line-clamp-8")).toBeNull();
      // Each opens on its own.
      await act(async () => toggles()[0].click());
      expect(toggles().map(button => button.getAttribute("aria-expanded"))).toEqual(["true", "false", "false"]);
      expect(folded()).toEqual([long("reply"), long("sending")]);
      // Copy takes the whole prompt, folded or open.
      const copies = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy"]')];
      await act(async () => copies[0].click());
      expect(writeText).toHaveBeenLastCalledWith(long("first"));
      await act(async () => copies[2].click());
      expect(writeText).toHaveBeenLastCalledWith(`> The answer.\n\n${long("reply")}`);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      tall.mockRestore();
      shown.mockRestore();
    }
  });
  it("draws a provider safety block once, as the provider's decision, with Edit and Learn more and no Retry", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const chat: Session = { ...session, kind: "chat", status: "idle" };
    const cyber = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. To get authorized for security work, join the Trusted Access for Cyber program: https://chatgpt.com/cyber";
    const failure = { category: "safety_block", reason: "cyber", code: "cyberPolicy", vendor: "openai", retryable: false, learnMoreUrl: "https://chatgpt.com/cyber", source: "typed" };
    const ask = event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "audit the auth flow" });
    // Codex reports the failure twice: the error notification, then the failed turn.
    const notified = event(2, "error", { status: "failed", text: cyber, data: { error: { message: cyber, codexErrorInfo: "cyberPolicy" }, failure } });
    const turnFailed = event(3, "error", { status: "failed", title: "Codex turn failed", text: cyber, data: { turn: { status: "failed" }, failure } });
    try {
      await act(async () => root.render(<AgentConversation session={chat} events={[ask, notified, turnFailed]} onResolve={() => undefined} onRetryTurn={vi.fn()} onEditTurn={vi.fn()} />));
      const cards = host.querySelectorAll("[role=alert]");
      expect(cards).toHaveLength(1);
      const card = cards[0] as HTMLElement;
      expect(card.dataset.failureKind).toBe("safety");
      expect(card.className).not.toContain("destructive");
      expect(card.textContent).toContain("Flagged by OpenAI's cyber safeguards");
      expect(card.textContent).toContain("Bridge did not send it again.");
      const labels = [...card.querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
      expect(labels).toContain("Edit in composer");
      expect(labels).not.toContain("Retry the same message");
      const link = card.querySelector("a");
      expect(link?.textContent).toBe("Learn more");
      expect(link?.getAttribute("href")).toBe("https://chatgpt.com/cyber");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
  it("does not draw Claude's synthesized API error as a reply above its card", () => {
    const refusal = "API Error: Sonnet 5's safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities faster, but can sometimes flag legitimate cybersecurity work.";
    const claude: Session = { ...session, harness: "claude", kind: "chat", status: "idle", model: "claude-sonnet-5" };
    const html = renderToStaticMarkup(<AgentConversation session={claude} events={[
      event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "look at this exploit" }),
      event(2, "message.completed", { itemId: "a1", role: "assistant", status: "completed", text: refusal, data: { model: "<synthetic>", stop_reason: "refusal" } }),
      event(3, "error", { status: "failed", text: refusal, data: { stop_reason: "refusal" } }),
    ]} onResolve={() => undefined} />);
    expect(html).not.toContain("intentionally broad safeguards");
    expect(html).toContain("Flagged by Anthropic&#x27;s cyber safeguards");
    expect(html.match(/role="alert"/g)).toHaveLength(1);
  });
  it("calls a Claude session limit a usage limit, in the warning card", () => {
    const claude: Session = { ...session, harness: "claude", kind: "chat", status: "idle", model: "claude-sonnet-5" };
    const html = renderToStaticMarkup(<AgentConversation session={claude} events={[
      event(1, "error", { status: "failed", text: "You've hit your session limit · resets 6:20pm (Asia/Calcutta)" }),
    ]} onResolve={() => undefined} />);
    expect(html).toContain("Claude usage limit reached");
    expect(html).toContain('data-failure-kind="usage-limit"');
    expect(html).not.toContain("Something went wrong");
  });
  it("shows a safety reroute as a visible row that says why", () => {
    const html = renderToStaticMarkup(<AgentConversation session={{ ...session, kind: "chat", status: "idle" }} events={[
      event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "trace the exploit" }),
      event(2, "model.rerouted", { status: "completed", title: "Model rerouted", text: "Claude retried this turn on claude-sonnet-5-5 after claude-opus-5-5 declined it (cyber safeguards).", data: { fromModel: "claude-opus-5-5", toModel: "claude-sonnet-5-5", reason: "refusal", category: "cyber" } }),
    ]} onResolve={() => undefined} />);
    expect(html).not.toContain("Used 1 tool");
    expect(html).toContain("declined the turn (cyber safeguards)");
    expect(html).toMatch(/→/);
    // Codex's own reroute reads the same way.
    const codex = renderToStaticMarkup(<AgentConversation session={{ ...session, kind: "chat", status: "idle" }} events={[
      event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "scan it" }),
      event(2, "model.rerouted", { status: "completed", title: "Model rerouted", text: "Codex moved this turn from gpt-5.6-sol to gpt-5.6-terra because OpenAI flagged possible high-risk cyber activity.", data: { threadId: "t", turnId: "u", fromModel: "gpt-5.6-sol", toModel: "gpt-5.6-terra", reason: "highRiskCyberActivity" } }),
    ]} onResolve={() => undefined} />);
    expect(codex).toContain("OpenAI flagged possible high-risk cyber activity");
    expect(codex).not.toContain("Used 1 tool");
    // A subagent-local refusal reroute names the subagent reply rather than the whole turn,
    // and stored replay renders identically.
    const localStored: SessionEntry = {
      id: "e-reroute", sessionId: "s", parentEntryId: null, sequence: 2, semanticSchemaVersion: 2,
      kind: "model.rerouted",
      payload: {
        status: "completed", title: "Model rerouted",
        text: "Claude retried a subagent's reply on claude-sonnet-5-5 after claude-opus-5-5 declined it (cyber safeguards).",
        data: { fromModel: "claude-opus-5-5", toModel: "claude-sonnet-5-5", reason: "refusal", category: "cyber", scope: "local" },
      },
      providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
    };
    const replayed = renderToStaticMarkup(<AgentConversation session={{ ...session, kind: "chat", status: "idle" }} forestEntries={[localStored]} activeLeafId="e-reroute" onResolve={() => undefined} />);
    expect(replayed).toContain("declined a subagent&#x27;s reply (cyber safeguards)");
    expect(replayed).not.toContain("Used 1 tool");
  });
  it("draws a provider's own reconnect as a status line, not an error card", () => {
    const html = renderToStaticMarkup(<AgentConversation session={{ ...session, kind: "chat" }} events={[
      event(1, "error", { status: "retrying", text: "Reconnecting... 2/5", data: { willRetry: true } }),
    ]} onResolve={() => undefined} />);
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('role="status"');
    expect(html).toContain("Reconnecting... 2/5");
  });
  it("does not reproject an unchanged durable branch on live-only updates", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const project = vi.spyOn(conversation, "projectSessionConversation");
    const forestEntries: SessionEntry[] = [{ id: "e1", sessionId: "s", parentEntryId: null,
      sequence: 1, semanticSchemaVersion: 2, kind: "assistant.message", payload: { text: "history", itemId: "old" },
      providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" }];
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      for (const text of ["a", "ab", "abc"]) {
        await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined}
          forestEntries={forestEntries} activeLeafId="e1" events={[event(0, "message.delta", { text, itemId: "new" })]} />));
      }
      expect(project).toHaveBeenCalledTimes(1);
      await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined}
        forestEntries={[...forestEntries]} activeLeafId="e1" events={[]} />));
      expect(project).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      project.mockRestore();
    }
  });

  const editToolEvent = event(1, "tool.started", { itemId: "t", title: "Edit src/App.tsx", status: "completed", data: { type: "fileChange", path: "src/App.tsx" } });

  async function mountConversation(extraProps: Record<string, unknown>) {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} events={[editToolEvent]} {...extraProps} />));
    const group = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Edited"));
    if (group) await act(async () => {
      group.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    return { container, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
  }

  it("makes an edit tool's path a link into Files when an opener exists", async () => {
    const onOpenFile = vi.fn();
    const { container, unmount } = await mountConversation({ workspaceFiles: ["src/App.tsx"], onOpenFile });
    const link = container.querySelector<HTMLButtonElement>('button[aria-label="Open src/App.tsx in Files"]')!;
    expect(link).not.toBeNull();
    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpenFile).toHaveBeenCalledWith("src/App.tsx", undefined);
    await unmount();
  });

  it("labels a subagent's tool row and leaves the parent's own row unlabelled", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const subagent = { sessionId: "ses_child", agent: "general", title: "Look up the facts" };
    await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "tool.started", { itemId: "task", title: "Look up the facts", status: "completed", data: { tool: "task" } }),
      event(2, "command.completed", { itemId: "c1", title: "cat facts.txt", status: "completed", data: { command: "cat facts.txt", subagent } }),
    ]} />));
    const group = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-expanded") !== null);
    if (group && group.getAttribute("aria-expanded") === "false") await act(async () => {
      group.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const chips = [...container.querySelectorAll<HTMLElement>("[data-subagent]")];
    expect(chips.map(chip => chip.dataset.subagent)).toEqual(["ses_child"]);
    expect(chips[0].textContent).toContain("general");
    expect(chips[0].dataset.tip).toBe("Subagent: Look up the facts");
    const rows = [...container.querySelectorAll<HTMLElement>("[data-tool-row]")];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector("[data-subagent]")).toBeNull();
    expect(rows[1].querySelector("[data-subagent]")).not.toBeNull();
    await act(async () => root.unmount());
    container.remove();
  });

  it("leaves the tool path inert without an opener", async () => {
    const { container, unmount } = await mountConversation({});
    expect(container.querySelector('[data-tip="src/App.tsx"]')?.textContent).toBe("src");
    expect(container.querySelector('button[aria-label="Open src/App.tsx in Files"]')).toBeNull();
    await unmount();
  });


  // A session left on its adapter's default stores no model id. `modelLabel`
  // renders that absence as an em dash, which the narration row would have
  // read out as "— is reading your message…".
  it("copies a settled assistant reply as its Markdown and ticks", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const reply = event(1, "message.completed", { itemId: "a", role: "assistant", status: "completed", text: "**Done.** See `src/app.ts`." });
    await act(async () => root.render(<AgentConversation session={session} events={[reply]} onResolve={() => undefined} onRemember={() => undefined} />));
    const bar = host.querySelector("[data-reply-actions]")!;
    expect(bar.getAttribute("data-reply-actions")).toBe("latest");
    const labels = [...bar.querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
    expect(labels.slice(0, 2)).toEqual(["Copy", "Remember this"]);
    await act(async () => { (bar.querySelector('button[aria-label="Copy"]') as HTMLButtonElement).click(); });
    expect(writeText).toHaveBeenCalledWith("**Done.** See `src/app.ts`.");
    expect(bar.querySelector('button[aria-label="Copied"]')).not.toBeNull();
    await act(async () => root.unmount());
    host.remove();
  });

  it("keeps the bar visible on the latest reply only, and offers none while streaming", () => {
    const older = event(1, "message.completed", { itemId: "a", role: "assistant", status: "completed", text: "First." });
    const ask = event(2, "message.completed", { itemId: "u", role: "user", status: "completed", text: "And?" });
    const latest = event(3, "message.completed", { itemId: "b", role: "assistant", status: "completed", text: "Second." });
    const html = renderToStaticMarkup(<AgentConversation session={session} events={[older, ask, latest]} onResolve={() => undefined} />);
    expect(html.match(/data-reply-actions="latest"/g)).toHaveLength(1);
    expect(html.match(/data-reply-actions="hover"/g)).toHaveLength(1);
    const streaming = event(3, "message.delta", { itemId: "b", role: "assistant", status: "streaming", text: "Sec" });
    const live = renderToStaticMarkup(<AgentConversation session={session} events={[older, streaming]} onResolve={() => undefined} />);
    expect(live).not.toContain('data-reply-actions="latest"');
  });

  it("gives a user bubble Copy without adding in-flow height", () => {
    const ask = event(1, "message.completed", { itemId: "u", role: "user", status: "completed", text: "Fix the build" });
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(<AgentConversation session={session} events={[ask]} onResolve={() => undefined} />);
    const bar = host.querySelector("[data-reply-actions]")!;
    expect(bar.querySelector('button[aria-label="Copy"]')).not.toBeNull();
    // Out of flow: a hidden bar must not pad the bubble.
    expect(bar.className).toContain("absolute");
    expect(bar.className).toContain("opacity-0");
  });

  it("shows Thinking in the startup row and never names the model", () => {
    for (const model of [null, session.model]) {
      const html = renderToStaticMarkup(<AgentConversation session={{ ...session, model }} onResolve={() => undefined} events={[]} working />);
      expect(html).toContain(">Thinking<");
      expect(html).not.toContain("is reading your message");
      expect(html).not.toContain("GPT Luna");
    }
  });

  it("renders the worker placeholder as a pulsing status, not italic prose", () => {
    const reply = event(1, "message.completed", { itemId: "a", role: "assistant", status: "completed", text: "_Checking on workers…_" });
    const html = renderToStaticMarkup(<AgentConversation session={session} events={[reply]} onResolve={() => undefined} />);
    expect(html).toContain("data-thinking-row");
    expect(html).toMatch(/class="[^"]*thinking-word[^"]*">Checking on workers…</);
    expect(html).not.toContain("<em>");
  });

  it("pulses the Thinking word, and holds it static under reduced motion", async () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} working />);
    expect(html).toMatch(/class="[^"]*thinking-word[^"]*">Thinking</);
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
    try {
      (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} events={[]} working />));
      const word = [...container.querySelectorAll("span")].find(span => span.textContent === "Thinking")!;
      expect(word).toBeTruthy();
      expect(word.className).not.toContain("thinking-word");
      await act(async () => root.unmount());
      container.remove();
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  // The startup row's whole job is to say *which* agent is starting and how
  // long it has been. Contract: testing/feat-startup-mark-and-switch-checkpoint.md.
  it("wears the harness's own mark while starting, turning", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} working />);
    expect(html).toContain('data-harness="codex"');
    expect(html).toContain("harness-mark-live");
    expect(html).not.toContain('data-harness="claude"');
  });

  it("marks a Claude session with Claude's figure, not Codex's", () => {
    const html = renderToStaticMarkup(<AgentConversation session={{ ...session, harness: "claude" }} onResolve={() => undefined} events={[]} working />);
    expect(html).toContain('data-harness="claude"');
    expect(html).not.toContain('data-harness="codex"');
  });

  it("keeps the mark and drops the label once streaming has begun", () => {
    const streamingEvent = event(1, "message.completed", { itemId: "a", role: "assistant", status: "streaming", text: "Wor" });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[streamingEvent]} working />);
    expect(html).not.toContain("is reading your message");
  });

  it.each([
    { elapsed: 10_400, label: "10s" },
    { elapsed: 42_163_000, label: "11h 42m" },
  ])("keeps the status first and formats a $elapsed ms wait as $label", async ({ elapsed, label }) => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} events={[]} working />));
      vi.setSystemTime(Date.now() + elapsed - 250);
      await act(async () => { vi.advanceTimersByTime(250); });
      const line = container.querySelector<HTMLElement>(".tabular-nums")!;
      expect(line).not.toBeNull();
      expect(line.textContent).toBe(label);
      const row = line.parentElement!;
      expect(row.textContent).toBe(`Thinking${label}`);
      await act(async () => root.unmount());
      container.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  // The card used to print the reason twice: once as body text and once as a raw
  // <code> block, which is how a model switch read `before_downgrade` twice.
  it("states a compaction reason once, in English", () => {
    const requested: SessionEntry = { id: "e1", sessionId: "s", parentEntryId: null, sequence: 1, semanticSchemaVersion: 2, kind: "compaction.requested", payload: { reason: "before_downgrade", attempt: 0 }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[requested]} activeLeafId="e1" />);
    expect(html).toContain("Before switching models");
    expect(html).not.toContain("before_downgrade");
    expect(html.split("Before switching models").length - 1).toBe(1);
  });

  it("explains compaction recovery and prevents duplicate retries", async () => {
    let rejectRetry!: (reason: Error) => void;
    const onRetryCompaction = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectRetry = reject; }));
    const failed: SessionEntry = {
      id: "failed",
      sessionId: "s",
      parentEntryId: null,
      sequence: 1,
      semanticSchemaVersion: 2,
      kind: "compaction.failed",
      payload: {
        reason: "checkpoint turn could not start: provider pipe is closed",
        message: "Compaction could not reach a ready provider. The original conversation history is intact.",
        retryable: true,
        recoveryAction: "Retry compaction when the provider is ready, or keep working with the original history.",
      },
      providerEventId: null,
      contextVisibility: "eligible",
      tokenEstimate: null,
      createdAt: "now",
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[failed]} activeLeafId="failed" onRetryCompaction={onRetryCompaction}/>));

    expect(container.textContent).toContain("original conversation history is intact");
    expect(container.textContent).toContain("Retry compaction when the provider is ready");
    expect(container.textContent).not.toContain("provider pipe is closed");
    const retry = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Retry compaction"))!;
    await act(async () => {
      retry.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      retry.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onRetryCompaction).toHaveBeenCalledTimes(1);
    expect(retry.disabled).toBe(true);

    await act(async () => rejectRetry(new Error("The provider is still offline")));
    expect(container.textContent).toContain("The provider is still offline.");
    expect(retry.disabled).toBe(false);
    await act(async () => root.unmount());
    container.remove();
  });

  // Lifecycle plumbing replayed as collapsed "Used tools" groups before and
  // around the user's messages after a reload; a model change replayed as a
  // group of one. Contract: fix-cross-harness-switch-and-shell-polish.md §3.
  it("keeps lifecycle entries out of a replayed transcript", () => {
    const machine = (id: string, kind: string, sequence: number, payload: Record<string, unknown> = {}): SessionEntry =>
      ({ id, sessionId: "s", parentEntryId: sequence === 1 ? null : `e${sequence - 1}`, sequence, semanticSchemaVersion: 2, kind, payload, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" });
    const entries = [
      machine("e1", "session.started", 1, { status: "ready" }),
      machine("e2", "user.message", 2, { text: "hi" }),
      machine("e3", "session.status", 3, { status: "working" }),
      machine("e4", "assistant.message", 4, { role: "assistant", text: "Hey! What are we building?" }),
      machine("e5", "turn.completed", 5, {}),
    ];
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={entries} activeLeafId="e5" />);
    expect(html).toContain("What are we building?");
    expect(html).not.toContain("Used tools");
    expect(html).not.toContain("used tools");
  });

  it("renders a replayed model change as a divider, not a tools group", () => {
    const changed: SessionEntry = { id: "e1", sessionId: "s", parentEntryId: null, sequence: 1, semanticSchemaVersion: 2, kind: "session.model_changed", payload: { role: "system", status: "ready", title: "Chat model changed", text: "Chat runtime changed.", data: { previousHarness: "codex", previousModel: "gpt-5.6-luna", harness: "claude", model: "opus", freshProviderSession: true } }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[changed]} activeLeafId="e1" />);
    expect(html).toContain("Codex · GPT Luna → Claude · Opus");
    expect(html).not.toContain("Used tools");
  });

  it("renders a same-harness model change via the stable marker, not a tools group", () => {
    // Same-harness switches are truthful — `freshProviderSession: false` —
    // so the divider must key off `modelChanged: true`, the marker every
    // model change carries.
    const changed: SessionEntry = { id: "e1", sessionId: "s", parentEntryId: null, sequence: 1, semanticSchemaVersion: 2, kind: "session.model_changed", payload: { role: "system", status: "ready", title: "Chat model changed", text: "Chat model changed.", data: { previousHarness: "codex", previousModel: "stub-fast", harness: "codex", model: "stub-standard", modelChanged: true, freshProviderSession: false } }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[changed]} activeLeafId="e1" />);
    expect(html).not.toContain("Used tools");
    expect(html).toContain("→");
  });

  describe("while the harness compacts its context", () => {
    const compacting = event(0, "context.compacting", { sequence: 0, status: "inProgress", data: { harness: "claude" } });
    const render = (events: AgentEvent[], working = true) => renderToStaticMarkup(
      <AgentConversation session={session} onResolve={() => undefined} events={events} working={working} />,
    );

    it("says so, with the compacting harness's mark, instead of claiming to think", () => {
      const html = render([compacting]);
      expect(html).toContain("Compacting context");
      expect(html).toContain('data-harness="claude"');
      expect(html).not.toContain(">Thinking<");
    });

    it("says so after the harness has opened a turn around it", () => {
      expect(render([compacting, event(1, "turn.started")])).toContain("Compacting context");
    });

    it("keeps compaction visible while a background process is still running", () => {
      const background = event(1, "tool.started", {
        itemId: "tests", status: "inProgress", title: "Rust tests",
        data: { background: true, command: "cargo test" },
      });
      const html = render([background, compacting]);
      expect(html).toContain("Compacting context");
      expect(html).toContain("cargo test");
      expect(html.slice(html.indexOf("data-current-activity"))).not.toContain(">Working<");
    });

    it("stops saying so once the boundary lands", () => {
      const html = render([compacting, event(2, "context.compacted", { status: "completed", data: { harness: "claude" } })]);
      expect(html).not.toContain("Compacting context");
      expect(html).toContain("Context compacted");
    });

    it("stops saying so once the turn is over, however it ended", () => {
      expect(render([compacting, event(2, "turn.completed")])).not.toContain("Compacting context");
    });

    it("never claims a compaction for a session that has no turn", () => {
      const idle: Session = { ...session, status: "idle" };
      const html = renderToStaticMarkup(<AgentConversation session={idle} onResolve={() => undefined} events={[compacting]} working={false} />);
      expect(html).not.toContain("Compacting context");
    });
  });

  it("narrates a model switch with the incoming harness's mark, and no first-launch note anywhere", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} modelSwitch={{ harness: "claude", label: "Opus" }} />);
    expect(html).toContain("Switching to Opus");
    expect(html).toContain('data-harness="claude"');
    expect(html).not.toContain('data-harness="codex"');
    expect(html).not.toContain("First time opening this chat");
  });

  it("shows a skeleton while an existing chat's history loads, not the new-chat greeting", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={undefined} />);
    expect(html).toContain('aria-label="Loading conversation"');
    expect(html).toContain('<span class="sr-only">Loading conversation</span>');
    expect(html).toContain('data-skeleton-row="user"');
    expect(html).toContain('data-skeleton-row="prose"');
    expect(html).toContain('data-skeleton-row="tool"');
    expect(html).toContain("skeleton-shimmer");
    expect(html).toContain("max-w-conversation");
    expect(html).not.toContain("Opening conversation");
    expect(html).not.toContain("animate-spin");
    expect(html).not.toContain("animate-pulse");
    expect(html).not.toContain('style="');
    expect(html).not.toContain("What should we");
  });

  it("lays the skeleton out with the compact transcript padding in a tile", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={undefined} density="compact" />);
    expect(html).toContain('aria-label="Loading conversation"');
    expect(html).toContain("px-3 pb-6 pt-3");
    expect(html).not.toContain("sm:px-8");
  });

  it("keeps the greeting for a loaded-but-empty chat", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[]} />);
    expect(html).not.toContain('aria-label="Loading conversation"');
    expect(html).toContain("What should we build?");
  });

  it("shows live content through a forest refetch instead of the skeleton", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "message.completed", { itemId: "m", role: "assistant", text: "Still here", status: "completed" }),
    ]} forestEntries={undefined} />);
    expect(html).toContain("Still here");
    expect(html).not.toContain('aria-label="Loading conversation"');
  });

  it("shows revision-bound verification without requiring a committed contract file", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} completion={{ attemptId:"a",contractId:"c",verdict:"waived",repository:{head:"abcdef1234567890",dirtyDigest:"clean"},passedRequired:1,totalRequired:2,markdownCommitted:false,waiverReason:"Browser unavailable",checks:[{checkId:"tests",kind:"deterministic",required:true,status:"passed",executor:"bridge.shell",command:"bun test",verifierFamily:null,detail:"159 passed",outputDigest:"d",artifactRefs:[]},{checkId:"journey",kind:"user_testing",required:true,status:"skipped",executor:"bridge.worker",command:null,verifierFamily:"claude",detail:"No browser",outputDigest:null,artifactRefs:[]}]} } />);
    expect(html).toContain("Verified with waiver");
    expect(html).toContain("saved locally and has not been committed");
    expect(html).toContain("abcdef123456");
    expect(html).toContain("Browser unavailable");
    expect(html).toContain("Skipped");
    // One even border, no side accents: a light 2px tick on each side drew
    // the card as a pair of brackets.
    expect(html).not.toContain("border-x-2");
    expect(html).not.toContain("border-l-2");
  });

  it.each([
    ["verifying", "Verifying", "Pending"],
    ["changes_requested", "Changes requested", "Failed"],
    ["verified", "Verified", "Passed"],
    ["superseded", "Evidence superseded", "Stale"],
    ["waived", "Verified with waiver", "Skipped"],
  ] as const)("renders %s as a distinct proof state", (verdict, title, checkStatus) => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} completion={completion(verdict)}/>);
    expect(html).toContain(title);
    expect(html).toContain(checkStatus);
  });

  it("offers a human waiver only for unresolved nonterminal proof", () => {
    const open = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} onWaiveCompletion={async () => undefined} events={[]} completion={completion("changes_requested")}/>);
    expect(open).toContain("Waive unresolved checks");
    const verified = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} onWaiveCompletion={async () => undefined} events={[]} completion={completion("verified")}/>);
    expect(verified).not.toContain("Waive unresolved checks");
    const legacy = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} onWaiveCompletion={async () => undefined} events={[]} completion={completion("superseded")}/>);
    expect(legacy).not.toContain("Waive all required checks");
  });

  it("shows why a superseded proof waits and waives every required check", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const waive = vi.fn().mockResolvedValue(undefined);
    const stale = completion("superseded");
    stale.canWaiveSuperseded = true;
    stale.reverifyReason = "verification attempt budget exhausted; a human waiver is required";
    stale.checks = [
      { ...stale.checks[0], checkId: "previously-passed", status: "passed" },
      { ...stale.checks[0], checkId: "stale-check", status: "stale" },
      { ...stale.checks[0], checkId: "optional", required: false, status: "stale" },
    ];
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} onWaiveCompletion={waive} events={[]} completion={stale}/>));
      expect(host.textContent).toContain(stale.reverifyReason);
      const button = [...host.querySelectorAll("button")].find(item => item.textContent?.includes("Waive all required checks"));
      expect(button).toBeDefined();
      await act(async () => button!.click());
      const input = host.querySelector('textarea[aria-label="Waiver reason"]') as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Reviewed the adopted tree");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(waive).toHaveBeenCalledWith("a", ["previously-passed", "stale-check"], "Reviewed the adopted tree");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders normalized primitives as GUI cards without a terminal surface", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "message.completed", { itemId: "m", role: "assistant", text: "Structured response", status: "completed" }),
      event(2, "plan.updated", { title: "Plan", data: { plan: [{ step: "Render GUI", status: "completed" }] } }),
      event(3, "approval.requested", { title: "Approve command", status: "pending", data: { command: "bun test" } })
    ]}/>);
    expect(html).toContain("Structured response");
    expect(html).toContain("Approve command");
    expect(html).not.toContain("terminal-host");
    expect(html).not.toContain("xterm");
  });
  const staleBase = (divergence: Record<string, unknown>) => [
    event(1, "workspace.stale_base", {
      title: "Workspace is behind",
      text: "this workspace is behind origin/main",
      data: { staleBase: true, divergence },
    }),
  ];

  it("does not offer a refresh a fast-forward cannot perform", () => {
    // The reported case: a fresh worktree with one commit on it. `refresh` is a
    // strict fast-forward, so the button could only ever produce an error.
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined}
      events={staleBase({ behind: 104, ahead: 1, baseRef: "origin/main", dirty: false })}
      onRefreshBase={async () => undefined}/>);
    expect(html).not.toContain("Refresh workspace");
    expect(html).toContain("cannot be fast-forwarded");
    expect(html).toContain("1 commit that origin/main does not");
  });

  it("does not offer a refresh over uncommitted changes", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined}
      events={staleBase({ behind: 104, ahead: 0, baseRef: "origin/main", dirty: true })}
      onRefreshBase={async () => undefined}/>);
    expect(html).not.toContain("Refresh workspace");
    expect(html).toContain("uncommitted changes");
  });

  it("still offers the refresh when a fast-forward is possible", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined}
      events={staleBase({ behind: 104, ahead: 0, baseRef: "origin/main", dirty: false })}
      onRefreshBase={async () => undefined}/>);
    expect(html).toContain("Refresh workspace");
    expect(html).not.toContain("cannot be fast-forwarded");
  });

  it("renders active forest cards and hides raw provider frames", () => {
    const entry = (id:string,parentEntryId:string|null,kind:string,payload:Record<string,unknown>,sequence:number,contextVisibility="eligible"):SessionEntry => ({ id,sessionId:"s",parentEntryId,sequence,semanticSchemaVersion:2,kind,payload,providerEventId:null,contextVisibility,tokenEstimate:null,createdAt:"now" });
    const entries = [entry("one",null,"checkpoint",{summary:"Durable checkpoint"},1),entry("two","one","compaction",{summary:"Reduced context",reason:"manual"},2),entry("three","two","provider.unknown",{title:"Provider frame",raw:"secret"},3,"raw")];
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={entries} activeLeafId="three"/>);
    expect(html).toContain("Durable checkpoint");
    expect(html).toContain("Reduced context");
    // Raw provider telemetry is internal, not conversation — it must not render.
    expect(html).not.toContain("Provider frame");
    expect(html).not.toContain("secret");
  });
  it("offers only same-turn approval for delegation path scope", () => {
    const entry: SessionEntry = { id:"approval",sessionId:"s",parentEntryId:null,sequence:4,semanticSchemaVersion:2,kind:"approval.requested",payload:{status:"pending",approvalType:"delegation_path_scope",title:"Approve delegation write scope"},providerEventId:null,contextVisibility:"eligible",tokenEstimate:null,createdAt:"now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[entry]} activeLeafId="approval"/>);
    expect(html).toContain("Allow once");
    expect(html).not.toContain("Allow for session");
  });
  it("renders only provider-offered permission actions and makes policy decisions inert", () => {
    const requested = event(41, "permission.requested", { status:"pending", title:"Run command", data:{actions:[{decision:"accept",optionId:"yes-once",label:"Proceed once"}]} });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[requested]}/>);
    expect(html).toContain("Proceed once");
    expect(html).not.toContain("Allow for session");
    expect(html).not.toContain("Decline");

    // A grant the person made in advance is not news: no card at all, as with
    // Claude and Codex in Full access, which never ask.
    const automatic = event(42, "permission.requested", { status:"settling", title:"Run command", data:{resolvedBy:"policy",reason:"Auto-approve provider permissions",actions:[{decision:"accept",label:"Allow once"}]} });
    const policyHtml = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[automatic]}/>);
    expect(policyHtml).not.toContain("Run command");
    expect(policyHtml).not.toContain("by policy");

    // One that could not be delivered is the person's to see, and stays inert.
    const undelivered = event(43, "permission.requested", { status:"failed", title:"Run command", data:{resolvedBy:"policy",reason:"agent exited",actions:[{decision:"accept",label:"Allow once"}]} });
    const failedHtml = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[undelivered]}/>);
    expect(failedHtml).toContain("Could not be delivered by policy");
    expect(failedHtml).not.toContain("—");
    expect(failedHtml).not.toContain("Allow once</button>");
  });

  it("keeps an agent's long option label inside the card, with the whole of it in a tooltip", () => {
    const long = "Always allow `git push origin feature/a-very-long-branch-name` in this project";
    const requested = event(44, "permission.requested", { status:"pending", title:"Run command", data:{actions:[{decision:"acceptForSession",label:long},{decision:"decline",label:"Decline"}]} });
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[requested]}/>);
    const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent === label)!;
    expect(button(long).classList.contains("max-w-full")).toBe(true);
    expect(button(long).querySelector("span")!.classList.contains("truncate")).toBe(true);
    expect(button(long).getAttribute("data-tip")).toBe(long);
    expect(button("Decline").hasAttribute("data-tip")).toBe(false);
  });

  it("shows a permission's command once, in its well", () => {
    const command = "git fetch origin -q && git log --oneline -3";
    const requested = event(43, "permission.requested", { status:"pending", title:"Run this command?", text:command, data:{command,actions:[{decision:"accept",label:"Allow once"}]} });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[requested]}/>);
    expect(html.split("git fetch origin -q").length - 1).toBe(1);
    expect(html).toContain("<code");
  });

  it("holds permission actions disabled until a deferred resolution settles", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let release!: () => void;
    const deferred = new Promise<void>(resolve => { release = resolve; });
    const onResolve = vi.fn(() => deferred);
    const requested = event(43, "permission.requested", { status:"pending", title:"Run command", data:{actions:[{decision:"accept",optionId:"once",label:"Allow once"},{decision:"decline",optionId:"no",label:"Decline"}]} });
    await act(async () => root.render(<AgentConversation session={session} onResolve={onResolve} events={[requested]}/>));
    const allow = [...container.querySelectorAll("button")].find(button => button.textContent === "Allow once")!;
    await act(async () => allow.dispatchEvent(new MouseEvent("click", { bubbles:true })));
    expect(onResolve).toHaveBeenCalledWith(43, "accept", "once");
    expect([...container.querySelectorAll("button")].every(button => button.disabled)).toBe(true);
    const pressed = [...container.querySelectorAll("button")].find(button => button.textContent === "Allow once")!;
    expect(pressed.getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).not.toMatch(/Applying/);
    await act(async () => release());
    await act(async () => root.unmount());
    container.remove();
  });
  it("surfaces a rejected delegation as a distinct row instead of silently dropping it", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.rejected", { role: "system", status: "failed", title: "Delegation rejected", text: "unknown variant `none`", data: { reason: "unknown variant `none`", willRetry: true, attempt: 1 } })
    ]}/>);
    expect(html).toContain("Delegation request rejected");
    expect(html).toContain("Attempt 1");
    expect(html).toContain("Unknown variant");
    expect(html).toContain("Asked the orchestrator to fix and resend it.");
    expect(html).toContain('role="alert"');
    // A policy rejection never reached the launch, so there is no launch track.
    expect(html).not.toContain("Launch progress");

    const exhausted = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.rejected", { role: "system", status: "failed", text: "bad", data: { reason: "bad", willRetry: false, attempt: 3 } })
    ]}/>);
    expect(exhausted).toContain("Correction limit reached");
  });
  it("shows launch failures in plain words, where the launch stopped, and that the orchestrator will not wait", () => {
    const reason = "opencode cannot run a read_only worker, so this delegation was not started. Re-delegate with a compatible harness (claude, codex) or change the write mode.";
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.rejected", { role: "system", status: "failed", title: "Worker failed to start", text: reason, data: { launchFailed: true, phase: "routing", reason, willRetry: false, orchestratorNotified: true } })
    ]}/>);
    expect(html).toContain("Worker didn&#x27;t start");
    expect(html).toContain("OpenCode cannot run a read-only worker.");
    expect(html).toContain("Re-delegate with a compatible harness (Claude, Codex)");
    expect(html).toContain("Orchestrator notified. It won&#x27;t wait for this worker.");
    const doc = new DOMParser().parseFromString(html, "text/html");
    const steps = [...doc.querySelectorAll('ol[aria-label="Launch progress"] li')].map(step => step.textContent);
    expect(steps).toEqual(["Policy: passed", "Route: stopped", "Workspace: not reached", "Start: not reached"]);
    expect(doc.querySelector('[aria-current="step"]')?.textContent).toBe("Route: stopped");
    // The raw reason waits behind Details; the card itself shows no wire ids.
    expect(doc.body.textContent).not.toContain("read_only");
    expect(doc.querySelector('button[aria-expanded="false"]')?.textContent).toContain("Details");

    const unknown = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.rejected", { role: "system", status: "failed", text: "x", data: { launchFailed: true, phase: "from_the_future", reason: "x", willRetry: false, orchestratorNotified: false } })
    ]}/>);
    expect(unknown).not.toContain("Launch progress");
    expect(unknown).toContain("couldn&#x27;t be told");
  });
  it("reveals and copies the raw launch failure reason", async () => {
    const reason = "opencode cannot run a read_only worker, so this delegation was not started.";
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.rejected", { role: "system", status: "failed", text: reason, data: { launchFailed: true, phase: "spawn", reason, willRetry: false, orchestratorNotified: true } })
    ]}/>));
    const details = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Details"))!;
    expect(details.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("code")).toBeNull();
    await act(async () => details.click());
    expect(details.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(details.getAttribute("aria-controls")!)!;
    expect(panel.querySelector("code")?.textContent).toBe(reason);
    const copy = panel.querySelector<HTMLButtonElement>('button[aria-label="Copy error"]')!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(reason);
    expect(panel.querySelector("button")?.getAttribute("aria-label")).toBe("Copied");
    await act(async () => details.click());
    expect(host.querySelector("code")).toBeNull();
    await act(async () => root.unmount());
    host.remove();
  });
  it("offers adopt and discard for changes that never reached the workspace", () => {
    const binding = { sessionId: "child", parentSessionId: "s", workspaceId: "w", worktreePath: "/tmp/workers/child", worktreeBranch: "bridge/task-worker-child", taskWorktreePath: "/tmp/task", state: "pending_adoption", head: "2b43aaad", baseCommit: "90ce51c", baseBranch: "bridge/task", baselineDirtyPaths: [], changedPaths: ["src/components/Markdown.tsx"], diffstat: "1 file(s) changed, 12 insertion(s), 3 deletion(s)", dirty: false, detail: null, createdAt: "now", updatedAt: "now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} pendingAdoptions={[binding]} onResolveAdoption={async () => undefined}/>);
    expect(html).toContain("Worker changes are ready to review");
    expect(html).toContain("src/components/Markdown.tsx");
    expect(html).toContain("1 file(s) changed");
    expect(html).toContain("bridge/task-worker-child");
    expect(html).toContain("Adopt changes");
    expect(html).toContain("Discard");
    expect(html).toContain("Choose to finish this session");
    expect(html).toContain('role="alert"');
  });
  it("disables the adoption choice while a decision is already settling", () => {
    const binding = { sessionId: "child", parentSessionId: "s", workspaceId: "w", worktreePath: "/tmp/workers/child", worktreeBranch: "b", taskWorktreePath: "/tmp/task", state: "settling", head: null, baseCommit: null, baseBranch: null, baselineDirtyPaths: [], changedPaths: [], diffstat: null, dirty: true, detail: "adopt in progress", createdAt: "now", updatedAt: "now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} pendingAdoptions={[binding]} onResolveAdoption={async () => undefined}/>);
    expect(html).toContain('aria-label="Finishing"');
    expect(html).toContain("disabled");
  });
  it("shows the routing reason, remediation, and write scope on a delegation approval", () => {
    const entry: SessionEntry = { id:"approval",sessionId:"s",parentEntryId:null,sequence:5,semanticSchemaVersion:2,kind:"approval.requested",payload:{status:"pending",approvalType:"delegation_path_scope",title:"Approve delegation write scope",objective:"Render Mermaid inline",reason:"owned_path_provenance_required",remediation:"these write paths were proposed by the agent and were not explicitly authorized.",requestedOwnedPaths:["src/**","docs/**"]},providerEventId:null,contextVisibility:"eligible",tokenEstimate:null,createdAt:"now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[entry]} activeLeafId="approval"/>);
    // A pending card labels its well with what accepting grants.
    const well = new DOMParser().parseFromString(html, "text/html").querySelector("code")!;
    expect(well.previousElementSibling?.textContent).toBe("Lets workers delegated in this turn write to these paths");
    expect(html).toContain("src/**");
    expect(html).toContain("docs/**");
    expect(html).toContain("owned_path_provenance_required");
    // The raw policy code must live inside the collapsed "Policy" disclosure and
    // nowhere else — counting occurrences would also pass if the disclosure
    // vanished and the sole code moved back into the remediation body, so assert
    // the structure: the code is within the <details> and absent once it is gone.
    const doc = new DOMParser().parseFromString(html, "text/html");
    const policy = Array.from(doc.querySelectorAll("details")).find(node => node.querySelector("summary")?.textContent === "Policy");
    expect(policy).toBeTruthy();
    expect(policy?.textContent).toContain("owned_path_provenance_required");
    policy?.remove();
    expect(doc.body.textContent).not.toContain("owned_path_provenance_required");
    expect(html).toContain("were not explicitly authorized");
    expect(html).toContain("Render Mermaid inline");
  });
  it("says an unscoped delegation approval has no path limit rather than showing an empty scope", () => {
    const entry: SessionEntry = { id:"approval",sessionId:"s",parentEntryId:null,sequence:5,semanticSchemaVersion:2,kind:"approval.requested",payload:{status:"pending",approvalType:"delegation_path_scope",title:"Approve delegation write scope",objective:"Review PR #7",reason:"owned_path_provenance_required",requestedOwnedPaths:[]},providerEventId:null,contextVisibility:"eligible",tokenEstimate:null,createdAt:"now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[entry]} activeLeafId="approval"/>);
    expect(html).toContain("Lets workers delegated in this turn write with no path limit");
    expect(html).toContain("No path limit (the worker named none)");
  });
  it("states what a write-scope approval grants, with the write mode and role, and the paths when named", () => {
    const entry: SessionEntry = { id:"approval",sessionId:"s",parentEntryId:null,sequence:5,semanticSchemaVersion:2,kind:"approval.requested",payload:{status:"pending",approvalType:"delegation_path_scope",title:"Approve delegation write scope",objective:"Render Mermaid inline",reason:"owned_path_provenance_required",requestedOwnedPaths:["src/components/**"],writeMode:"isolated",role:"implementation"},providerEventId:null,contextVisibility:"eligible",tokenEstimate:null,createdAt:"now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[entry]} activeLeafId="approval"/>);
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
    expect(text).toContain("Lets workers delegated in this turn write to these paths");
    expect(text).toContain("src/components/**");
    expect(text).toContain("Requested by an implementation worker, isolated.");
    expect(text).toContain("Applies to any worker in this turn, whatever its role or write mode.");
    expect(text).not.toContain("no path limit");
    expect(html).toContain("Allow once");
    expect(html).toContain("Decline");
  });
  it("says plainly that an unscoped write approval has no path limit, and says workers write anywhere in their worktree", () => {
    const entry: SessionEntry = { id:"approval",sessionId:"s",parentEntryId:null,sequence:5,semanticSchemaVersion:2,kind:"approval.requested",payload:{status:"pending",approvalType:"delegation_path_scope",title:"Approve delegation write scope",objective:"Review the PR",requestedOwnedPaths:[],writeMode:"shared",role:"verification"},providerEventId:null,contextVisibility:"eligible",tokenEstimate:null,createdAt:"now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[entry]} activeLeafId="approval"/>);
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
    expect(text).toContain("Lets workers delegated in this turn write with no path limit");
    expect(text).toContain("Covers workers that name no paths. A worker that names paths gets its own request.");
    expect(text).toContain("No path limit (the worker named none)");
    expect(text).not.toContain("write to these paths");
    expect(text).toContain("Requested by a verification worker, shared.");
  });
  const approvalText = (status: string, paths: string[], extra: Record<string, unknown> = {}) => {
    const entry: SessionEntry = { id:"approval",sessionId:"s",parentEntryId:null,sequence:5,semanticSchemaVersion:2,kind:"approval.requested",payload:{status,approvalType:"delegation_path_scope",title:"Approve delegation write scope",requestedOwnedPaths:paths,...extra},providerEventId:null,contextVisibility:"eligible",tokenEstimate:null,createdAt:"now" };
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} forestEntries={[entry]} activeLeafId="approval"/>);
    return new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
  };
  it("words the grant in the past tense once accepted, and keeps the no-path caveat", () => {
    expect(approvalText("accept", ["src/**"])).toContain("Allowed workers delegated in this turn to write to these paths");
    const open = approvalText("accept", []);
    expect(open).toContain("Allowed workers delegated in this turn to write with no path limit");
    expect(open).toContain("Covers workers that name no paths.");
  });
  it("states no grant on a declined or cancelled card", () => {
    for (const status of ["decline", "cancel"]) {
      for (const paths of [["src/**"], []]) {
        const text = approvalText(status, paths, { role: "implementation", writeMode: "isolated" });
        expect(text).not.toContain("Lets workers");
        expect(text).not.toContain("Allowed workers");
        expect(text).not.toContain("Covers workers");
        expect(text).not.toContain("Applies to any worker");
        expect(text).toContain("Requested by an implementation worker, isolated.");
        expect(text).toContain("Write scope");
      }
    }
  });
  it("builds the request line from whichever of role and write mode the card carries", () => {
    expect(approvalText("pending", ["src/**"], { role: "research" })).toContain("Requested by a research worker.");
    expect(approvalText("pending", ["src/**"], { writeMode: "isolated" })).toContain("Requested with isolated write mode.");
    expect(approvalText("pending", ["src/**"])).not.toContain("Requested");
  });
  it("mirrors a background worker's approval onto the parent instead of calling it a failure", () => {
    const blocked = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.blocked", { role: "system", status: "waiting", title: "Implementation · strong needs your approval", text: "Run bun install?", data: { childBlocked: true, childSessionId: "child", label: "Implementation · strong", objective: "Render Mermaid inline", command: "bun install", cwd: "/repo", ownedPaths: ["src/**"], orchestratorNotified: true } })
    ]}/>);
    expect(blocked).toContain("needs your approval");
    expect(blocked).toContain("bun install");
    expect(blocked).toContain("/repo");
    expect(blocked).toContain("write scope: src/**");
    expect(blocked).toContain("idle until you do");
    expect(blocked).toContain('role="alert"');
    // A blocked child must never be presented as a failed launch.
    expect(blocked).not.toContain("Worker didn&#x27;t start");
    expect(blocked).not.toContain("Delegation request rejected");

    const resolved = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.blocked", { role: "system", status: "accept", title: "Implementation · strong approval accept", data: { childBlocked: false, childSessionId: "child", label: "Implementation · strong", outcome: "accept" } })
    ]}/>);
    expect(resolved).toContain("approval accept");
    expect(resolved).not.toContain('role="alert"');
  });
  it("gives the mirrored block a way to reach the worker's own approval", () => {
    const data = { childBlocked: true, childSessionId: "child-77", label: "Implementation · strong", command: "bun install", ownedPaths: ["src/**"] };
    const actionable = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} onOpenSession={() => undefined} events={[
      event(1, "delegation.blocked", { role: "system", status: "waiting", title: "worker needs your approval", data })
    ]}/>);
    expect(actionable).toContain("Open worker to approve");
    // Without a navigation handler the block stays a plain instruction, never a dead button.
    const inert = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[
      event(1, "delegation.blocked", { role: "system", status: "waiting", title: "worker needs your approval", data })
    ]}/>);
    expect(inert).not.toContain("Open worker to approve");
    expect(inert).toContain("Open the worker");
  });
  it("calls the open handler with the worker's id from the mirrored block's hop", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const blocked = event(1, "delegation.blocked", { role: "system", status: "waiting", title: "worker needs your approval", data: { childBlocked: true, childSessionId: "child-77", label: "Implementation · strong", command: "bun install" } });
    const openSession = vi.fn();
    try {
      await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} onOpenSession={openSession} events={[blocked]}/>));
      const hop = [...host.querySelectorAll("button")].find(item => item.textContent?.includes("Open worker to approve"));
      expect(hop).toBeTruthy();
      expect([...host.querySelectorAll("button")].some(item => item.textContent?.trim() === "Allow once")).toBe(false);
      await act(async () => hop!.click());
      expect(openSession).toHaveBeenCalledWith("child-77");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
  it("surfaces conversation and file-state divergence", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} repositoryDivergence="diverged"/>);
    expect(html).toContain("This branch&#x27;s context predates the current file state.");
    expect(html).toContain('role="alert"');
  });
  it("names a worker's real failure cause and offers the retry Bridge stopped taking", () => {
    const failed = event(20, "delegation.result", {
      itemId: "result-w1", role: "system", status: "completed", title: "Worker result",
      text: "Could not finish the migration guard.",
      data: {
        childSessionId: "w1", delivered: true, status: "failed",
        failureClass: "permanent",
        failureCause: "a check the worker ran failed: cargo test store",
        canRetry: true,
      },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[failed]} onRetryWorker={async () => undefined} onOpenSession={() => undefined}/>);
    // The cause, not "Worker finished".
    expect(html).toContain("a check the worker ran failed: cargo test store");
    expect(html).toContain("Retry this task");
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("Worker finished");
  });

  it("says plainly when a worker's result could not be read, and does not dress it as a task failure", () => {
    const unreadable = event(21, "delegation.result", {
      itemId: "result-w2", role: "system", status: "completed", title: "Worker result",
      text: "I refactored the store and the tests pass.",
      data: {
        childSessionId: "w2", delivered: true, status: "protocol_invalid",
        failureClass: "protocol_invalid",
        failureCause: "the worker's result could not be read as a result",
        canRetry: true,
      },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[unreadable]} onRetryWorker={async () => undefined}/>);
    expect(html).toContain("could not be read");
    expect(html).toContain("nothing below has been verified");
    // The worker's own words survive, unverified.
    expect(html).toContain("the tests pass");
  });

  it("distinguishes a worker provider limit from a task failure", () => {
    const limited = event(21, "delegation.result", {
      itemId: "result-w-limit", role: "system", status: "completed", title: "Worker result",
      text: "You've hit your usage limit.",
      data: {
        childSessionId: "w-limit", delivered: true, status: "failed",
        failureClass: "provider_limit",
        failureCause: "the provider reached its usage or rate limit (usage limit)",
        canRetry: true,
      },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[limited]} onRetryWorker={async () => undefined}/>);
    expect(html).toContain("the provider reached its usage or rate limit");
    expect(html).toContain("reached its usage or rate limit rather than failing the task");
  });

  const resultRow = (id: number, child: string, data: Record<string, unknown> = {}) => event(id, "delegation.result", {
    itemId: `result-${id}`, role: "system", status: "completed", title: "Worker result", text: "Done.",
    data: { childSessionId: child, delivered: true, status: "completed", ...data },
  });
  const reportedRuntime = (child: string, lastResult: Record<string, unknown>) => ({ sessionId: child, parentSessionId: "s", lifecycleState: "completed", resultStatus: "reported", lastResult } as unknown as WorkerRuntimeRecord);
  const factsOf = (html: string) => [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("[data-worker-result-facts]")].map(node => node.textContent);
  const test = (status: string) => ({ command: `check-${status}`, status });
  it("shows a finished worker's status, file count and checks on its row", () => {
    const runtime = reportedRuntime("w4", { status: "completed", filesChanged: ["a.rs", "b.rs", "c.rs"], tests: [test("passed"), test("passed")] });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(23, "w4")]} workerRuntimes={[runtime]}/>);
    expect(factsOf(html)).toEqual(["3 files · 2 checks passing"]);
  });
  it("lets the facts give way before the label, and keeps the full facts as the title", () => {
    const runtime = reportedRuntime("w4b", { status: "completed", filesChanged: ["a.rs", "b.rs", "c.rs"], tests: [test("passed"), test("passed"), test("skipped")] });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(23, "w4b")]} workerRuntimes={[runtime]}/>);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const facts = doc.querySelector("[data-worker-result-facts]")!;
    expect(facts.className).toContain("min-w-[3ch]");
    expect(facts.className).toContain("flex-1");
    expect(facts.className).toContain("truncate");
    expect(facts.getAttribute("data-tip")).toBe("3 files · 2 checks passing · 1 skipped");
    const label = [...facts.parentElement!.children].find(node => node.textContent?.startsWith("Worker finished"))!;
    for (const name of ["min-w-0", "shrink", "truncate"]) expect(label.className).toContain(name);
    expect(label.className).not.toContain("shrink-0");
    const bare = new DOMParser().parseFromString(renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(23, "w4c", { status: undefined })]} workerRuntimes={[]}/>), "text/html");
    const plain = [...bare.querySelectorAll("span")].find(node => node.textContent?.startsWith("Worker finished"))!;
    expect(plain.className).toBe("min-w-0 flex-1 overflow-hidden whitespace-nowrap text-ellipsis");
  });
  it("hides the model tag by the row's own width, with or without facts", () => {
    const rowOf = (html: string) => new DOMParser().parseFromString(html, "text/html");
    const withModel = (child: string, runtimes: WorkerRuntimeRecord[], data: Record<string, unknown>) => rowOf(renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(23, child, { model: "GPT Terra", effort: "medium", ...data })]} workerRuntimes={runtimes}/>));
    const reported = reportedRuntime("w4d", { status: "completed", filesChanged: ["a.rs"], tests: [test("passed")] });
    for (const doc of [withModel("w4d", [reported], {}), withModel("w4e", [], { status: undefined })]) {
      const tag = [...doc.querySelectorAll("em")].find(node => node.textContent?.includes("GPT Terra"))!;
      expect(tag.className).toContain("hidden");
      expect(tag.className).toContain("sm:@sm:inline");
      expect(tag.className.split(" ")).not.toContain("sm:inline");
      expect(tag.closest("button")!.className.split(" ")).toContain("@container");
    }
  });
  it("names skipped checks separately and never counts them as passing", () => {
    const wording = (tests: unknown[]) => factsOf(renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(25, "w6")]} workerRuntimes={[reportedRuntime("w6", { status: "completed", tests })]}/>))[0];
    expect(wording([test("passed"), test("passed")])).toBe("2 checks passing");
    expect(wording([test("passed"), test("passed"), test("skipped")])).toBe("2 checks passing · 1 skipped");
    expect(wording([test("passed"), test("failed"), test("skipped")])).toBe("1 of 3 checks failing · 1 skipped");
    expect(wording([test("skipped")])).toBe("1 check skipped");
  });
  it("shows a failed status on a finished worker's row", () => {
    const failed = resultRow(26, "w7", { status: "failed", canRetry: false });
    expect(factsOf(renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[failed]}/>))).toEqual(["failed"]);
  });
  it("shows files and checks only on a worker's newest result row", () => {
    const runtime = reportedRuntime("w8", { status: "completed", filesChanged: ["new.rs"], tests: [test("passed")] });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(27, "w8", { status: "failed" }), resultRow(28, "w8")]} workerRuntimes={[runtime]}/>);
    expect(factsOf(html)).toEqual(["failed", "1 file · 1 check passing"]);
  });
  it("gives a resumed worker's two spawns one newest-row owner of the result lists", () => {
    const spawn = (id: number) => event(id, "delegation.spawned", { itemId: `spawn-${id}`, role: "system", status: "working", title: "Delegated", text: "Objective", data: { childSessionId: "w9" } });
    const runtime = reportedRuntime("w9", { status: "completed", filesChanged: ["b.rs"], tests: [test("passed")] });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[spawn(30), resultRow(31, "w9", { status: "failed" }), spawn(32), resultRow(33, "w9")]} workerRuntimes={[runtime]}/>);
    expect(factsOf(html)).toEqual(["failed", "1 file · 1 check passing"]);
  });
  it("never counts an unknown status as passing, and says it", () => {
    const wording = (tests: unknown[]) => factsOf(renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(34, "w10")]} workerRuntimes={[reportedRuntime("w10", { status: "completed", tests })]}/>))[0];
    expect(wording([test("passed"), test("flaky")])).toBe("1 check passing · 1 unknown");
    expect(wording([test("flaky")])).toBe("1 check unknown");
    expect(wording([test("failed")])).toBe("1 of 1 check failing");
    expect(wording([test("failed"), test("passed"), test("passed")])).toBe("1 of 3 checks failing");
    expect(wording([])).toBeUndefined();
  });
  it("shows no facts on a completed worker's row when no result was reported, and a status that is news alone", () => {
    expect(factsOf(renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(24, "w5")]}/>))).toEqual([]);
    expect(factsOf(renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[resultRow(24, "w5", { status: "needs_delegation" })]}/>))).toEqual(["needs delegation"]);
  });
  it("leaves a successful worker result as the quiet row it was", () => {
    const done = event(22, "delegation.result", {
      itemId: "result-w3", role: "system", status: "completed", title: "Worker result",
      text: "Auth module refactored.",
      data: { childSessionId: "w3", delivered: true, status: "completed", canRetry: false },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[done]} onRetryWorker={async () => undefined}/>);
    // A worker, never a "subagent": Bridge's own word for what it delegates to.
    expect(html).toContain("Worker finished");
    expect(html).not.toContain("Retry this task");
  });

  /* ── A delegation in the orchestrator's transcript ─────────────────── */
  // Contract: testing/feat-agents-pane-auto-open.md, orchestrator transcript.

  const spawned = event(30, "delegation.spawned", {
    itemId: "spawn-w1", role: "system", status: "working", title: "Delegated to Implementation · strong",
    text: "Add refresh-token rotation",
    data: { childSessionId: "w1", modelLabel: "Fable", effort: "high" },
  });

  it("keeps a running worker to one quiet row, never a live worker card", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[spawned]} onOpenSession={() => undefined} onOpenAgent={() => undefined}/>);
    expect(html).toContain("Delegated");
    const row = [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("button")].find(button => button.textContent?.includes("Delegated"));
    expect(row?.getAttribute("aria-expanded")).toBe("false");
    expect(html).toContain("Fable · high");
    // The worker is watched in the Agents pane: its row carries no status,
    // feed or Stop. Counting the delegation's workers is the fan-out card's
    // job (FanOutCard.test.tsx), and it offers Stop only when the host can.
    expect(html).not.toContain('aria-label="Worker ');
    expect(html).not.toContain("WORKING");
    expect(html).not.toContain(">Stop<");
    expect(html).toContain("Show in Agents");
  });

  it("hands the worker's id to the host from Show in Agents", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const onOpenAgent = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined} forestEntries={[]} events={[spawned]} onOpenAgent={onOpenAgent}/>));
      const show = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Show in Agents"));
      expect(show).toBeTruthy();
      await act(async () => show!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(onOpenAgent).toHaveBeenCalledWith("w1");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers the Agents pane only when the host can open it", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[spawned]}/>);
    expect(html).toContain("Delegated");
    expect(html).not.toContain("Show in Agents");
  });

  it("folds the result onto the same quiet row", () => {
    const result = event(33, "delegation.result", {
      itemId: "result-w1", role: "system", status: "completed", title: "Worker result",
      text: "Rotation added.", data: { childSessionId: "w1", delivered: true, status: "completed" },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[spawned, result]} onOpenAgent={() => undefined}/>);
    expect(html.split("Worker finished").length - 1).toBe(1);
    expect(html).not.toContain("Delegated");
    expect(html).toContain("Show in Agents");
  });

  it("still shows a classified failure with its retry action after folding", () => {
    const failed = event(34, "delegation.result", {
      itemId: "result-w1", role: "system", status: "failed", title: "Worker finished without completing",
      text: "Nothing was changed.",
      data: { childSessionId: "w1", delivered: true, status: "failed", failureCause: "the worker stopped responding", failureClass: "stalled", canRetry: true },
    });
    const html = renderToStaticMarkup(<AgentConversation
      session={session}
      onResolve={() => undefined}
      events={[spawned, failed]}
      onRetryWorker={async () => undefined}
      onOpenSession={() => undefined}
    />);
    expect(html).toContain("the worker stopped responding");
    expect(html).toContain("Retry this task");
  });

  it("shows a chip when someone steers a worker", () => {
    const steered = event(35, "delegation.steered", {
      itemId: "steer-1", role: "system", status: "delivered", title: "You steered Implementation · strong",
      text: "use the existing store",
      data: { childSessionId: "w1", label: "Implementation · strong", steeredBy: "user", steerDelivered: true, landed: "now", orchestratorNotified: true },
    });
    const html = renderToStaticMarkup(<AgentConversation
      session={session}
      onResolve={() => undefined}
      events={[spawned, steered]}
      onOpenSession={() => undefined}
    />);
    expect(html).toContain("You steered Implementation · strong");
    expect(html).toContain("use the existing store");
    expect(html).not.toContain("NOT DELIVERED");
  });

  it("says so when a steer never reached the worker", () => {
    const undelivered = event(36, "delegation.steered", {
      itemId: "steer-2", role: "system", status: "undelivered", title: "Orchestrator steered Implementation · strong",
      data: { childSessionId: "w1", label: "Implementation · strong", steeredBy: "orchestrator", steerDelivered: false, landed: "undelivered", orchestratorNotified: true },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[undelivered]}/>);
    expect(html).toContain("NOT DELIVERED");
  });

  it("marks a queued steer as landing at the next step, not as failed", () => {
    // A provider that cannot take input mid-turn has the guidance durably
    // queued. That is a success with a delay, not a failure.
    const queued = event(37, "delegation.steered", {
      itemId: "steer-3", role: "system", status: "next_turn_boundary", title: "You steered Implementation · strong",
      text: "use the existing store",
      data: { childSessionId: "w1", label: "Implementation · strong", steeredBy: "user", steerDelivered: true, landed: "next_turn_boundary", orchestratorNotified: true },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[queued]}/>);
    expect(html).toContain("AT NEXT STEP");
    expect(html).not.toContain("NOT DELIVERED");
  });

  it("keeps a landed steer out of the failure state when only the orchestrator missed the notice", () => {
    const unnotified = event(38, "delegation.steered", {
      itemId: "steer-4", role: "system", status: "now", title: "You steered Implementation · strong",
      data: { childSessionId: "w1", label: "Implementation · strong", steeredBy: "user", steerDelivered: true, landed: "now", orchestratorNotified: false },
    });
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[unnotified]}/>);
    expect(html).not.toContain("NOT DELIVERED");
    expect(html).toContain("ORCHESTRATOR NOT TOLD");
  });

  it("draws the loading skeleton, and no notice, for a chat continued at a turn boundary", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} continuationFidelity="projected_at_boundary"/>);
    expect(html).toContain('aria-label="Loading conversation"');
    expect(html).not.toContain("Continuation");
  });

  it("warns when a chat was continued mid-turn", () => {
    const midTurn = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} continuationFidelity="projected_mid_turn"/>);
    expect(midTurn, "a theme's CSS leaves it alone").toMatch(/<div data-own-look="" role="alert"[^>]*>Continuation fidelity degraded/);
    expect(midTurn).toContain("Continuation fidelity degraded");
    expect(midTurn).toContain('role="alert"');
  });

  it("dresses a message on its way out like a sent one", () => {
    const html = renderToStaticMarkup(<AgentConversation session={session} onResolve={() => undefined} events={[]} pendingMessages={[{ text: "on its way", after: 0 }]} />);
    const host = document.createElement("div");
    host.innerHTML = html;
    const text = [...host.querySelectorAll("*")].find(each => !each.children.length && each.textContent === "on its way")!;
    expect(text.closest("[data-own-look]")).toBeNull();
  });

  it("reveals fork and rewind actions on hover for an entry-bearing message", async () => {
    const onForkSession = vi.fn();
    const onRewindEntry = vi.fn();
    const forestEntries: SessionEntry[] = [{
      id: "e-leaf", sessionId: "s", parentEntryId: null, sequence: 1, semanticSchemaVersion: 2,
      kind: "assistant.message", payload: { text: "first answer", itemId: "a1" },
      providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
    }];
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined}
      forestEntries={forestEntries} activeLeafId="e-leaf" events={[]}
      onForkSession={onForkSession} onRewindEntry={onRewindEntry} leafEntryIds={["e-leaf"]} />));
    const fork = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Fork from here")!;
    expect(fork).toBeTruthy();
    await act(async () => fork.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onForkSession).toHaveBeenCalledWith("s", "e-leaf");
    const rewind = [...container.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Rewind to here")!;
    expect(rewind).toBeTruthy();
    await act(async () => rewind.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onRewindEntry).toHaveBeenCalledWith("s", "e-leaf");
    await act(async () => root.unmount());
  });

  it("hides rewind off the leaves and hides both actions in a read-only transcript", async () => {
    const forestEntries: SessionEntry[] = [
      { id: "e-q", sessionId: "s", parentEntryId: null, sequence: 1, semanticSchemaVersion: 2,
        kind: "user.message", payload: { text: "question", itemId: "q1" },
        providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" },
      { id: "e-a", sessionId: "s", parentEntryId: "e-q", sequence: 2, semanticSchemaVersion: 2,
        kind: "assistant.message", payload: { text: "answer", itemId: "a1" },
        providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" },
    ];
    const container = document.createElement("div");
    const root = createRoot(container);
    const onForkSession = vi.fn();
    const onRewindEntry = vi.fn();
    await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined}
      forestEntries={forestEntries} activeLeafId="e-a" events={[]}
      onForkSession={onForkSession} onRewindEntry={onRewindEntry} leafEntryIds={["e-a"]} />));
    // Fork is available on both rows; rewind only on the leaf.
    const forks = [...container.querySelectorAll("button")].filter(button => button.getAttribute("aria-label") === "Fork from here");
    expect(forks.length).toBe(2);
    expect([...container.querySelectorAll("button")].filter(button => button.getAttribute("aria-label") === "Rewind to here")).toHaveLength(1);
    await act(async () => forks[0].dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onForkSession).toHaveBeenCalledWith("s", "e-q");
    await act(async () => root.render(<AgentConversation session={session} onResolve={() => undefined}
      forestEntries={forestEntries} activeLeafId="e-a" events={[]} readOnly
      onForkSession={onForkSession} onRewindEntry={onRewindEntry} leafEntryIds={["e-a"]} />));
    expect([...container.querySelectorAll("button")].every(button => button.getAttribute("aria-label") !== "Fork from here")).toBe(true);
    await act(async () => root.unmount());
  });

  it("keeps one reply node through the live-to-durable swap", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const stream = harnessStream("claude");
    const entries = durableEntriesFrom(stream[0].sessionId, stream);
    const reply = "Fixed the assertion in src/lib.rs.";
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const replyNodes = () => [...host.querySelectorAll(".md")].filter(node => node.textContent?.includes(reply));
    const chat = { ...session, id: stream[0].sessionId, harness: "claude", kind: "chat" as const };
    try {
      await act(async () => root.render(<AgentConversation session={chat} events={stream} forestEntries={[]} onResolve={() => undefined} />));
      const [live] = replyNodes();
      expect(live).toBeDefined();
      await act(async () => root.render(<AgentConversation session={chat} events={stream} forestEntries={entries} activeLeafId={entries[entries.length - 1].id} onResolve={() => undefined} />));
      const after = replyNodes();
      expect(after).toHaveLength(1);
      expect(after[0]).toBe(live);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps one reply node when the swap runs on the unnamed text match", async () => {
    // The swap above reduces a complete stream, so its terminal frame names the
    // reply and the two projections meet on identity. A provider that only names
    // a message when it finishes leaves the live window holding unnamed deltas
    // and no terminal event, and the merge has to pair those with the stored
    // reply by text instead. That pairing is a real match, so the row it hands
    // the reader has to be the row they were already looking at: keying the
    // survivor off the stored entry remounted it, and the exit/enter pair put
    // the reply on screen twice all over again.
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const reply = "Here is what I found in the store.";
    const live = [event(0, "message.delta", { itemId: null, role: "assistant", status: "streaming", text: reply })];
    const forest: SessionEntry[] = [
      { id: "e1", sessionId: "s", parentEntryId: null, sequence: 1, semanticSchemaVersion: 2, kind: "user.message", payload: { text: "where does it live?", role: "user", status: "completed" }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" },
      { id: "e2", sessionId: "s", parentEntryId: "e1", sequence: 7, semanticSchemaVersion: 2, kind: "assistant.message", payload: { itemId: "acp-message-1", text: reply, role: "assistant", status: "completed" }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" },
    ];
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const replyNodes = () => [...host.querySelectorAll(".md")].filter(node => node.textContent?.includes(reply));
    try {
      await act(async () => root.render(<AgentConversation session={session} events={live} forestEntries={[]} onResolve={() => undefined} />));
      const [before] = replyNodes();
      expect(before).toBeDefined();
      await act(async () => root.render(<AgentConversation session={session} events={live} forestEntries={forest} activeLeafId="e2" onResolve={() => undefined} />));
      const after = replyNodes();
      expect(after).toHaveLength(1);
      expect(after[0]).toBe(before);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });


  it("streams prose at full ink", async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(<AgentConversation session={session} events={[event(0, "message.delta", { itemId: "m", role: "assistant", text: "Streaming now" })]} forestEntries={[]} onResolve={() => undefined} />));
      expect(host.querySelector(".md")).not.toBeNull();
      expect(host.querySelector(".md.dim")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});

it("folds a provider Agent call and its lifecycle into one quiet child pointer", () => {
  const subagent={sessionId:"agent-tool",agent:"Explore",title:"Check authentication"};
  const events=[
    event(1,"tool.started",{itemId:"agent-tool",title:"Agent",status:"running",data:{name:"Agent",input:{description:"Check authentication",prompt:"Read auth",subagent_type:"Explore"}}}),
    event(2,"subagent.started",{status:"working",data:{childSessionId:"bridge-child",subagent}}),
    event(3,"tool.completed",{itemId:"agent-tool",status:"completed",text:"Async agent launched successfully. Internal metadata",data:{name:"Agent",input:{prompt:"Read auth",subagent_type:"Explore"},aggregatedOutput:"Async agent launched successfully"}}),
    event(4,"subagent.completed",{status:"completed",data:{childSessionId:"bridge-child",subagent}}),
  ];
  const html=renderToStaticMarkup(<AgentConversation session={session} events={events} onResolve={()=>undefined} onOpenAgent={()=>undefined}/>);
  expect(html).not.toContain("Async agent launched");
  expect(html.split("Show in Agents").length-1).toBe(1);
  expect(html).not.toContain("Subagent finished");
  expect(html).toContain("Subagent");
});

it("keeps a known child's final report out of the parent's collaboration tool card", () => {
  const data={childSessionId:"bridge-child",subagent:{sessionId:"provider-child",agent:"codex",title:"Research"}};
  const events=[event(1,"subagent.started",{data}),event(2,"tool.completed",{itemId:"wait-call",title:"wait",status:"completed",data:{type:"collabAgentToolCall",tool:"wait",receiverThreadIds:["provider-child"],agentsStates:{"provider-child":{status:"completed",message:"CHILD_ONLY_REPORT"}}}}),event(3,"subagent.completed",{data,status:"completed"})];
  const html=renderToStaticMarkup(<AgentConversation session={session} events={events} onResolve={()=>undefined} onOpenAgent={()=>undefined}/>);
  expect(html).not.toContain("CHILD_ONLY_REPORT");
  expect(html.split("Show in Agents").length-1).toBe(1);
});
