// The comment rail beside a synced page (A8): threads in page order, the
// detached ones in their own group, replies, resolve and reopen, and requests
// for the page owner's agent with their status. Comment words are other
// people's: shown as text, never as Markdown or HTML.

import { useState, type ReactNode } from "react";
import { Bot, Check, MessageSquare, RotateCcw, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { RowButton } from "@/components/ui/row";
import { Textarea } from "@/components/ui/textarea";
import { relativeTime } from "../../connectorSurface";
import { friendlyError } from "../../errors";
import { bridgeApi } from "../../api";
import type { CommentAnchor, CommentDispatch, CommentDispatchDecision, CommentThread, PageComment, PageComments } from "../../protocol/generated/protocol";

const MAX_BODY = 4000;

const PILL: Record<CommentDispatch["status"], { label: string; variant: "muted" | "info" | "warning" | "success" | "error" }> = {
  queued: { label: "Queued", variant: "muted" },
  waiting_for_owner: { label: "Waiting for the owner", variant: "warning" },
  claimed: { label: "Running", variant: "info" },
  running: { label: "Running", variant: "info" },
  replied: { label: "Replied", variant: "success" },
  failed: { label: "Failed", variant: "error" },
  expired: { label: "Expired", variant: "muted" },
  canceled: { label: "Dismissed", variant: "muted" },
};

const OPEN = new Set<CommentDispatch["status"]>(["queued", "waiting_for_owner", "claimed", "running"]);

export function dispatchLabel(dispatch: CommentDispatch): string {
  return dispatch.status === "waiting_for_owner" && dispatch.waitingForYou ? "Waiting for you" : PILL[dispatch.status].label;
}

/** `@[Name](person:id)` reads as `@Name`. */
export const plainMentions = (body: string) => body.replace(/@\[([^\]\n]{1,80})\]\(person:[A-Za-z0-9_-]{1,64}\)/g, "@$1");

export interface CommentRailProps {
  pageId: string;
  comments: PageComments;
  /** A passage the person chose to comment on, waiting for its first words. */
  draftAnchor: CommentAnchor | null;
  activeThread: string | null;
  /** Store what was typed in the page first, so a quote's place is current. */
  flush: () => Promise<boolean>;
  onChanged: (next: PageComments) => void;
  onActivate: (threadId: string | null) => void;
  onCancelDraft: () => void;
  onClose: () => void;
  onError: (message: string) => void;
}

function Composer({ placeholder, submitLabel, canAsk, autoFocus, onSubmit, onCancel }: { placeholder: string; submitLabel: string; canAsk: boolean; autoFocus?: boolean; onSubmit: (body: string, ask: boolean) => Promise<boolean>; onCancel?: () => void }) {
  const [body, setBody] = useState("");
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    const sent = await onSubmit(body, ask);
    setBusy(false);
    if (sent) { setBody(""); setAsk(false); }
  };
  return <form className="flex flex-col gap-1.5" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <Textarea
      aria-label={placeholder}
      placeholder={placeholder}
      value={body}
      maxLength={MAX_BODY}
      rows={2}
      autoFocus={autoFocus}
      onChange={event => setBody(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(); } if (event.key === "Escape" && onCancel) { event.preventDefault(); onCancel(); } }}
    />
    <div className="flex items-center gap-2">
      {canAsk && <label className="flex items-center gap-1.5 text-meta text-muted-foreground">
        <Checkbox checked={ask} onCheckedChange={checked => setAsk(checked === true)} aria-label="Ask the agent to answer" />
        Ask the agent
      </label>}
      <span className="ml-auto flex items-center gap-1">
        {onCancel && <Button variant="ghost" size="compact" onClick={onCancel}>Cancel</Button>}
        <Button type="submit" size="compact" disabled={!body.trim() || busy}>{submitLabel}</Button>
      </span>
    </div>
  </form>;
}

function Quote({ anchor, detached }: { anchor: CommentAnchor; detached?: boolean }) {
  return <blockquote className="m-0 line-clamp-3 border-l-2 border-warning/60 pl-2 text-meta text-muted-foreground">
    {detached && <span className="mr-1 font-medium text-foreground">Removed text:</span>}
    {anchor.exact}
  </blockquote>;
}

function Comment({ comment }: { comment: PageComment }) {
  const agent = comment.actor.startsWith("agent:");
  return <li className="flex flex-col gap-0.5">
    <span className="flex items-baseline gap-1.5 text-meta">
      {agent && <Bot size={12} aria-hidden="true" className="self-center text-muted-foreground" />}
      <span className="font-medium text-foreground">{comment.label}</span>
      <span className="text-faint">{relativeTime(comment.createdAt)}</span>
    </span>
    <p className="m-0 whitespace-pre-wrap break-words text-ui text-foreground">{comment.deleted ? <span className="italic text-muted-foreground">Deleted</span> : plainMentions(comment.body)}</p>
  </li>;
}

function Waiting({ dispatch, onDecide }: { dispatch: CommentDispatch; onDecide: (decision: CommentDispatchDecision) => void }) {
  return <div role="group" aria-label="Request for your agent" className="flex flex-col gap-1.5 rounded-app bg-warning/8 p-2">
    <p className="m-0 text-meta text-foreground">{dispatch.requestedByName} asked your agent to answer. It runs on this Mac only if you choose.</p>
    <div className="flex flex-wrap gap-1">
      <Button size="compact" onClick={() => onDecide("page_only")}>Answer with this page only</Button>
      <Button size="compact" variant="outline" onClick={() => onDecide("linked_chat")}>Send to the page's chat</Button>
      <Button size="compact" variant="ghost" onClick={() => onDecide("dismiss")}>Dismiss</Button>
    </div>
    <p className="m-0 text-micro text-muted-foreground">Page only: no shell, files, memory, connectors or sharing. The page's chat keeps that chat's access.</p>
  </div>;
}

function Thread({ thread, comments, active, run, onActivate }: { thread: CommentThread; comments: PageComments; active: boolean; run: (work: () => Promise<PageComments>) => Promise<boolean>; onActivate: () => void }) {
  const [replying, setReplying] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const starter = thread.comments[0];
  const canResolve = comments.canResolveAny || (comments.canComment && !!starter?.mine);
  const open = thread.dispatch && OPEN.has(thread.dispatch.status);
  const last = thread.comments.filter(comment => !comment.deleted).at(-1);
  if (thread.resolved && !showResolved) {
    return <li><RowButton size="sm" tone="muted" onClick={() => setShowResolved(true)}>
      <Check size={12} aria-hidden="true" className="mr-1 inline" />Resolved{thread.resolvedByName ? ` by ${thread.resolvedByName}` : ""}: {plainMentions(starter?.body ?? "").slice(0, 60)}
    </RowButton></li>;
  }
  return <li>
    <article aria-label={`Thread by ${starter?.label ?? "someone"}`} aria-current={active || undefined} onClick={onActivate} className={`flex flex-col gap-2 rounded-panel p-2.5 ring-1 ${active ? "ring-ring" : "ring-border"}`}>
      {thread.anchor && <Quote anchor={thread.anchor} detached={thread.placement === "detached"} />}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">{thread.comments.map(comment => <Comment key={comment.id} comment={comment} />)}</ul>
      {thread.dispatch && <div className="flex items-center gap-1.5">
        <Badge size="sm" variant={thread.dispatch.status === "waiting_for_owner" && thread.dispatch.waitingForYou ? "warning" : PILL[thread.dispatch.status].variant}>{dispatchLabel(thread.dispatch)}</Badge>
        <span className="text-micro text-faint">asked by {thread.dispatch.requestedByName}</span>
      </div>}
      {thread.dispatch?.status === "waiting_for_owner" && thread.dispatch.waitingForYou && <Waiting dispatch={thread.dispatch} onDecide={decision => void run(() => bridgeApi.decideCommentDispatch(comments.pageId, thread.dispatch!.id, decision))} />}
      {replying
        ? <Composer placeholder="Reply" submitLabel="Reply" canAsk={comments.canSendToAgent && !open} autoFocus onCancel={() => setReplying(false)}
          onSubmit={async (body, ask) => {
            const sent = await run(() => bridgeApi.addPageComment({ pageId: comments.pageId, threadId: thread.threadId, body, sendToAgent: ask || null }));
            if (sent) setReplying(false);
            return sent;
          }} />
        : <div className="flex flex-wrap items-center gap-1">
          {comments.canComment && !thread.resolved && <Button size="compact" variant="ghost" onClick={() => setReplying(true)}><MessageSquare aria-hidden="true" />Reply</Button>}
          {comments.canSendToAgent && !open && !thread.resolved && last && <Button size="compact" variant="ghost" onClick={() => void run(() => bridgeApi.dispatchCommentToAgent(comments.pageId, last.id))}><Bot aria-hidden="true" />Send to agent</Button>}
          {canResolve && (thread.resolved
            ? <Button size="compact" variant="ghost" onClick={() => void run(() => bridgeApi.resolvePageComment(comments.pageId, thread.threadId, false))}><RotateCcw aria-hidden="true" />Reopen</Button>
            : <Button size="compact" variant="ghost" onClick={() => void run(() => bridgeApi.resolvePageComment(comments.pageId, thread.threadId, true))}><Check aria-hidden="true" />Resolve</Button>)}
        </div>}
    </article>
  </li>;
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return <section aria-label={label} className="flex flex-col gap-2">
    <h3 className="m-0 text-meta font-medium text-muted-foreground">{label}</h3>
    <ul className="m-0 flex list-none flex-col gap-2 p-0">{children}</ul>
  </section>;
}

export function CommentRail({ pageId, comments, draftAnchor, activeThread, flush, onChanged, onActivate, onCancelDraft, onClose, onError }: CommentRailProps) {
  const run = async (work: () => Promise<PageComments>) => {
    try {
      onChanged(await work());
      return true;
    } catch (error) {
      onError(friendlyError(error, "Couldn't save the comment."));
      return false;
    }
  };
  const placed = comments.threads.filter(thread => thread.placement !== "detached");
  const detached = comments.threads.filter(thread => thread.placement === "detached");
  const open = comments.threads.filter(thread => !thread.resolved).length;
  return <aside aria-label="Comments" className="flex w-full flex-col gap-3 @min-[1100px]/main:sticky @min-[1100px]/main:top-0 @min-[1100px]/main:max-h-screen @min-[1100px]/main:w-80 @min-[1100px]/main:overflow-y-auto">
    <header className="flex items-center gap-2">
      <h2 className="m-0 text-body font-semibold text-foreground">Comments</h2>
      {open > 0 && <span className="text-meta text-muted-foreground">{open}</span>}
      <Button size="icon-compact" variant="ghost" aria-label="Close comments" className="ml-auto" onClick={onClose}><X aria-hidden="true" /></Button>
    </header>
    {comments.notice && <p role="status" className="m-0 rounded-app bg-foreground/6 px-2.5 py-2 text-meta text-foreground">{comments.notice}</p>}
    {comments.canComment && (draftAnchor
      ? <div className="flex flex-col gap-2 rounded-panel p-2.5 ring-1 ring-ring">
        <Quote anchor={draftAnchor} />
        <Composer placeholder="Comment on this passage" submitLabel="Comment" canAsk={comments.canSendToAgent} autoFocus onCancel={onCancelDraft}
          onSubmit={async (body, ask) => {
            if (!(await flush())) return false;
            const sent = await run(() => bridgeApi.addPageComment({ pageId, anchor: draftAnchor, body, sendToAgent: ask || null }));
            if (sent) onCancelDraft();
            return sent;
          }} />
      </div>
      : <Composer placeholder="Comment on the page" submitLabel="Comment" canAsk={comments.canSendToAgent}
        onSubmit={(body, ask) => run(() => bridgeApi.addPageComment({ pageId, body, sendToAgent: ask || null }))} />)}
    {placed.length > 0 && <Group label="Threads">{placed.map(thread => <Thread key={thread.threadId} thread={thread} comments={comments} active={thread.threadId === activeThread} run={run} onActivate={() => onActivate(thread.threadId)} />)}</Group>}
    {detached.length > 0 && <Group label="Detached">{detached.map(thread => <Thread key={thread.threadId} thread={thread} comments={comments} active={thread.threadId === activeThread} run={run} onActivate={() => onActivate(thread.threadId)} />)}</Group>}
    {!comments.threads.length && !draftAnchor && <p className="m-0 text-meta text-muted-foreground">No comments yet. Select text and choose Comment to start a thread on it.</p>}
  </aside>;
}
