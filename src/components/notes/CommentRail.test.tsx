// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { resetMockComments } from "../../commentsMock";
import type { CommentAnchor, CommentDispatch, CommentThread, PageComment, PageComments } from "../../protocol/generated/protocol";
import { CommentRail, dispatchLabel, plainMentions, type CommentRailProps } from "./CommentRail";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetMockComments();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

const settle = async (ms = 0) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
const buttons = (label: string) => [...host.querySelectorAll("button")].filter(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
const click = async (label: string, index = 0) => {
  const target = buttons(label)[index];
  if (!target) throw new Error(`no button ${label}: ${host.textContent}`);
  await act(async () => { target.click(); });
  await settle();
};
const type = async (label: string, value: string) => {
  const input = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`);
  if (!input) throw new Error(`no field ${label}`);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

const stamp = "2026-12-01T10:00:00Z";
const comment = (id: string, body: string, extra: Partial<PageComment> = {}): PageComment => ({
  id, body, parentId: null, authorPersonId: "per_ada", authorName: "Ada", actor: "person", label: "Ada", mine: false, deleted: false, createdAt: stamp, updatedAt: stamp, ...extra,
});
const anchor = (exact: string): CommentAnchor => ({ exact, prefix: "", suffix: "", startUtf16: 0, endUtf16: exact.length, versionHash: null, headingSlug: null });
const dispatch = (status: CommentDispatch["status"], extra: Partial<CommentDispatch> = {}): CommentDispatch => ({
  id: "dsp_1", commentId: "cmt_1", status, requestedBy: "per_ada", requestedByName: "Ada", waitingForYou: false, errorCode: null, replyCommentId: null, createdAt: stamp, ...extra,
});
const thread = (id: string, extra: Partial<CommentThread> = {}): CommentThread => ({
  threadId: id, placement: "page", anchor: null, startUtf16: null, endUtf16: null, resolved: false, resolvedByName: null, comments: [comment(id, `Thread ${id}`)], dispatch: null, ...extra,
});
const page = (role: PageComments["role"], threads: CommentThread[], extra: Partial<PageComments> = {}): PageComments => ({
  pageId: "pg_1", role, threads, notice: null,
  canComment: role !== "viewer",
  canResolveAny: role === "owner" || role === "editor",
  canSendToAgent: role === "owner" || role === "editor",
  ...extra,
});

function Harness({ start, draftAnchor, ...rest }: { start: PageComments } & Partial<CommentRailProps>) {
  const [comments, setComments] = useState(start);
  const [draft, setDraft] = useState<CommentAnchor | null>(draftAnchor ?? null);
  return <CommentRail
    pageId={comments.pageId}
    comments={comments}
    draftAnchor={draft}
    activeThread={null}
    flush={async () => true}
    onChanged={setComments}
    onActivate={() => {}}
    onCancelDraft={() => setDraft(null)}
    onClose={() => {}}
    onError={() => {}}
    {...rest}
  />;
}
let mounts = 0;
const render = async (start: PageComments, props: Partial<CommentRailProps> = {}) => {
  mounts += 1;
  await act(async () => { root.render(<Harness key={mounts} start={start} {...props} />); });
  await settle();
};

describe("what each role can do", () => {
  const threads = [thread("cmt_1", { comments: [comment("cmt_1", "Mine", { mine: true })] }), thread("cmt_2")];

  it("a viewer reads threads but cannot write, resolve or ask the agent", async () => {
    await render(page("viewer", threads));
    expect(host.textContent).toContain("Mine");
    expect(host.querySelector("textarea")).toBeNull();
    expect(buttons("Reply")).toHaveLength(0);
    expect(buttons("Resolve")).toHaveLength(0);
    expect(buttons("Send to agent")).toHaveLength(0);
  });

  it("a commenter replies anywhere, resolves only their own thread and never asks the agent", async () => {
    await render(page("commenter", threads));
    expect(host.querySelector('textarea[aria-label="Comment on the page"]')).toBeTruthy();
    expect(host.textContent).not.toContain("Ask the agent");
    expect(buttons("Reply")).toHaveLength(2);
    expect(buttons("Resolve")).toHaveLength(1);
    expect(buttons("Send to agent")).toHaveLength(0);
  });

  it("an editor resolves any thread and can send one to the agent", async () => {
    await render(page("editor", threads));
    expect(host.textContent).toContain("Ask the agent");
    expect(buttons("Resolve")).toHaveLength(2);
    expect(buttons("Send to agent")).toHaveLength(2);
  });
});

describe("threads", () => {
  it("adds a page comment that asks the agent, shows Queued, then the agent's reply", async () => {
    await render(page("owner", []));
    expect(host.textContent).toContain("No comments yet");
    await type("Comment on the page", "Can you check the dates?");
    await act(async () => { host.querySelector<HTMLElement>('[aria-label="Ask the agent to answer"]')!.click(); });
    await click("Comment");
    expect(host.textContent).toContain("Can you check the dates?");
    expect(host.querySelector('[data-slot="badge"]')?.textContent).toBe("Queued");
    // The mock agent answers a moment later; the rail rereads on the change.
    const listed = await new Promise<PageComments>(resolve => { void bridgeApi.onNotesCommentsChanged(() => { void bridgeApi.listPageComments("pg_1").then(resolve); }); });
    await render(listed);
    expect(host.querySelector('[data-slot="badge"]')?.textContent).toBe("Replied");
    expect(host.textContent).toContain("Claude via You");
  });

  it("stores the page before a comment on a passage, and drops the draft after", async () => {
    const flush = vi.fn(async () => true);
    const add = vi.spyOn(bridgeApi, "addPageComment");
    await render(page("owner", []), { draftAnchor: anchor("the launch date"), flush });
    expect(host.querySelector("blockquote")?.textContent).toBe("the launch date");
    await type("Comment on this passage", "Too early?");
    await click("Comment");
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(add.mock.invocationCallOrder[0]);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ pageId: "pg_1", anchor: anchor("the launch date"), body: "Too early?" }));
    expect(host.querySelector('textarea[aria-label="Comment on this passage"]')).toBeNull();
    expect(host.querySelector('textarea[aria-label="Comment on the page"]')).toBeTruthy();
  });

  it("does not post when the page could not be stored", async () => {
    const add = vi.spyOn(bridgeApi, "addPageComment");
    await render(page("owner", []), { draftAnchor: anchor("x"), flush: async () => false });
    await type("Comment on this passage", "Hello");
    await click("Comment");
    expect(add).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on this passage"]')?.value).toBe("Hello");
  });

  it("gathers threads whose passage was deleted under Detached, with the removed text", async () => {
    await render(page("owner", [
      thread("cmt_1", { placement: "anchored", anchor: anchor("kept words"), startUtf16: 0, endUtf16: 10 }),
      thread("cmt_2", { placement: "detached", anchor: anchor("gone words") }),
    ]));
    const groups = [...host.querySelectorAll("section")].map(section => section.getAttribute("aria-label"));
    expect(groups).toEqual(["Threads", "Detached"]);
    const detached = host.querySelector('section[aria-label="Detached"]')!;
    expect(detached.textContent).toContain("Removed text:");
    expect(detached.textContent).toContain("gone words");
  });

  it("folds a resolved thread to one line until opened, and reopens it", async () => {
    await render(page("owner", [thread("cmt_1", { resolved: true, resolvedByName: "Ben" })]));
    expect(host.textContent).toContain("Resolved by Ben");
    expect(buttons("Reopen")).toHaveLength(0);
    const folded = [...host.querySelectorAll("button")].find(node => node.textContent?.includes("Resolved by Ben"))!;
    await act(async () => { folded.click(); });
    await click("Reopen");
    expect(host.textContent).not.toContain("Resolved by Ben");
    expect(buttons("Resolve")).toHaveLength(0);
  });

  it("shows comment text as text, with mentions as names", async () => {
    await render(page("owner", [thread("cmt_1", { comments: [comment("cmt_1", "Ask @[Ben Ito](person:per_ben) about <b>this</b>")] })]));
    expect(host.textContent).toContain("Ask @Ben Ito about <b>this</b>");
    expect(host.querySelector("article b")).toBeNull();
    expect(plainMentions("@[A](person:x) and @[B](https://evil)")).toBe("@A and @[B](https://evil)");
  });

  it("shows the core's notice", async () => {
    await render(page("owner", [], { notice: "The agent is busy; your comment was saved without asking it." }));
    expect(host.querySelector('[role="status"]')?.textContent).toContain("without asking it");
  });
});

describe("requests for the owner's agent", () => {
  it("names every status", () => {
    const labels = (["queued", "claimed", "running", "replied", "failed", "expired", "canceled", "waiting_for_owner"] as const).map(status => dispatchLabel(dispatch(status)));
    expect(labels).toEqual(["Queued", "Running", "Running", "Replied", "Failed", "Expired", "Dismissed", "Waiting for the owner"]);
    expect(dispatchLabel(dispatch("waiting_for_owner", { waitingForYou: true }))).toBe("Waiting for you");
  });

  it("asks the owner to choose for an editor's request, and sends the choice", async () => {
    const decide = vi.spyOn(bridgeApi, "decideCommentDispatch").mockImplementation(async () => page("owner", [thread("cmt_1", { dispatch: dispatch("queued") })]));
    await render(page("owner", [thread("cmt_1", { dispatch: dispatch("waiting_for_owner", { waitingForYou: true }) })]));
    expect(host.querySelector('[data-slot="badge"]')?.textContent).toBe("Waiting for you");
    expect(host.textContent).toContain("Ada asked your agent to answer");
    expect(buttons("Send to agent")).toHaveLength(0);
    await click("Answer with this page only");
    expect(decide).toHaveBeenCalledWith("pg_1", "dsp_1", "page_only");
    expect(host.querySelector('[role="group"]')).toBeNull();
    expect(host.querySelector('[data-slot="badge"]')?.textContent).toBe("Queued");
  });

  it.each([["Send to the page's chat", "linked_chat"], ["Dismiss", "dismiss"]] as const)("%s sends %s", async (label, decision) => {
    const decide = vi.spyOn(bridgeApi, "decideCommentDispatch").mockImplementation(async () => page("owner", []));
    await render(page("owner", [thread("cmt_1", { dispatch: dispatch("waiting_for_owner", { waitingForYou: true }) })]));
    await click(label);
    expect(decide).toHaveBeenCalledWith("pg_1", "dsp_1", decision);
  });

  it("an editor waiting on the owner sees the status but no choices", async () => {
    await render(page("editor", [thread("cmt_1", { dispatch: dispatch("waiting_for_owner") })]));
    expect(host.querySelector('[data-slot="badge"]')?.textContent).toBe("Waiting for the owner");
    expect(host.querySelector('[role="group"]')).toBeNull();
    expect(buttons("Send to agent")).toHaveLength(0);
  });

  it("offers Send to agent again once a request has finished", async () => {
    const send = vi.spyOn(bridgeApi, "dispatchCommentToAgent").mockImplementation(async () => page("owner", []));
    await render(page("owner", [thread("cmt_1", { dispatch: dispatch("failed"), comments: [comment("cmt_1", "First"), comment("cmt_9", "Second", { parentId: "cmt_1" })] })]));
    await click("Send to agent");
    expect(send).toHaveBeenCalledWith("pg_1", "cmt_9");
  });

  it("says why a request failed, and nothing while it runs", async () => {
    await render(page("owner", [
      thread("cmt_1", { dispatch: dispatch("failed", { errorCode: "no_agent" }) }),
      thread("cmt_2", { dispatch: dispatch("failed", { errorCode: "something_new" }) }),
      thread("cmt_3", { dispatch: dispatch("running", { errorCode: "no_agent" }) }),
    ]));
    const cards = [...host.querySelectorAll("article")].map(card => card.textContent ?? "");
    expect(cards[0]).toContain("no signed-in agent that can answer without tools, such as Claude or Codex");
    expect(cards[1]).toContain("The agent could not answer.");
    expect(cards[2]).not.toContain("without tools");
  });

  it("says why a change failed", async () => {
    const onError = vi.fn();
    vi.spyOn(bridgeApi, "resolvePageComment").mockRejectedValue(new Error("That thread is gone."));
    await render(page("owner", [thread("cmt_1")]), { onError });
    await click("Resolve");
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("That thread is gone"));
  });
});
