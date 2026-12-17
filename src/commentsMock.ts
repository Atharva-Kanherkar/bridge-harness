// Comments on a page for the mock backend (plain vite and tests): one person,
// who owns every page, so every control shows. A request for the agent is
// answered by "Claude via You" a moment later.

import type { AddPageCommentParams, CommentDispatchDecision, CommentThread, NoteCommentsChanged, PageComment, PageComments } from "./protocol/generated/protocol";

const ME = "per_mock";
const threads = new Map<string, CommentThread[]>();
const listeners = new Set<(payload: NoteCommentsChanged) => void>();
let next = 0;

const stamp = () => new Date().toISOString();
const id = (prefix: string) => `${prefix}_${(next += 1).toString().padStart(4, "0")}`;

export function resetMockComments() {
  threads.clear();
  next = 0;
}

export function onMockNotesCommentsChanged(handler: (payload: NoteCommentsChanged) => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}

function changed(pageId: string, threadId: string | null) {
  for (const listener of listeners) listener({ pageId, threadId });
}

function answer(pageId: string, notice: string | null = null): PageComments {
  return {
    pageId,
    role: "owner",
    canComment: true,
    canResolveAny: true,
    canSendToAgent: true,
    threads: structuredClone(threads.get(pageId) ?? []),
    notice,
  };
}

function comment(body: string, parentId: string | null, agent = false): PageComment {
  const at = stamp();
  return {
    id: id("cmt"),
    parentId,
    body,
    authorPersonId: ME,
    authorName: "You",
    actor: agent ? "agent:claude" : "person",
    label: agent ? "Claude via You" : "You",
    mine: !agent,
    deleted: false,
    createdAt: at,
    updatedAt: at,
  };
}

function thread(pageId: string, threadId: string): CommentThread {
  const found = threads.get(pageId)?.find(candidate => candidate.threadId === threadId);
  if (!found) throw new Error("That thread is gone.");
  return found;
}

function ask(pageId: string, found: CommentThread, commentId: string) {
  const dispatchId = id("dsp");
  found.dispatch = { id: dispatchId, commentId, status: "queued", requestedBy: ME, requestedByName: "You", waitingForYou: false, errorCode: null, replyCommentId: null, createdAt: stamp() };
  setTimeout(() => {
    const reply = comment("Done. I read the thread and answered here.", commentId, true);
    found.comments.push(reply);
    if (found.dispatch?.id === dispatchId) found.dispatch = { ...found.dispatch, status: "replied", replyCommentId: reply.id };
    changed(pageId, found.threadId);
  }, 600);
}

export async function mockListPageComments(pageId: string): Promise<PageComments> {
  return answer(pageId);
}

export async function mockAddPageComment(params: AddPageCommentParams): Promise<PageComments> {
  const body = params.body.trim();
  if (!body) throw new Error("Write something first.");
  const list = threads.get(params.pageId) ?? [];
  threads.set(params.pageId, list);
  let found: CommentThread;
  let added: PageComment;
  if (params.threadId) {
    found = thread(params.pageId, params.threadId);
    added = comment(body, params.parentId ?? found.threadId);
    found.comments.push(added);
  } else {
    added = comment(body, null);
    const anchor = params.anchor ?? null;
    found = {
      threadId: added.id,
      placement: anchor ? "anchored" : "page",
      startUtf16: anchor?.startUtf16 ?? null,
      endUtf16: anchor?.endUtf16 ?? null,
      anchor,
      resolved: false,
      resolvedByName: null,
      comments: [added],
      dispatch: null,
    };
    list.push(found);
  }
  if (params.sendToAgent) ask(params.pageId, found, added.id);
  changed(params.pageId, found.threadId);
  return answer(params.pageId);
}

export async function mockResolvePageComment(pageId: string, threadId: string, resolved: boolean): Promise<PageComments> {
  const found = thread(pageId, threadId);
  found.resolved = resolved;
  found.resolvedByName = resolved ? "You" : null;
  changed(pageId, threadId);
  return answer(pageId);
}

export async function mockDispatchCommentToAgent(pageId: string, commentId: string): Promise<PageComments> {
  const found = (threads.get(pageId) ?? []).find(candidate => candidate.comments.some(item => item.id === commentId));
  if (!found) throw new Error("That comment is gone.");
  ask(pageId, found, commentId);
  changed(pageId, found.threadId);
  return answer(pageId);
}

export async function mockDecideCommentDispatch(pageId: string, dispatchId: string, decision: CommentDispatchDecision): Promise<PageComments> {
  const found = (threads.get(pageId) ?? []).find(candidate => candidate.dispatch?.id === dispatchId);
  if (!found?.dispatch) throw new Error("That request is gone.");
  if (decision === "dismiss") found.dispatch = { ...found.dispatch, status: "canceled", waitingForYou: false };
  else ask(pageId, found, found.dispatch.commentId);
  changed(pageId, found.threadId);
  return answer(pageId);
}
