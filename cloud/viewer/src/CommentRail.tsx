// The comment rail on a shared page (A8), for a signed-in reader at their
// role: threads in page order with Detached apart, replies, resolve and
// reopen, and requests for the owner's agent. A request waiting on the owner
// is decided in Bridge, where the agent runs. Comment words are shown as
// text, never as Markdown or HTML.

import { useState, type ReactNode } from "react";
import { Bot, Check, MessageSquare, RotateCcw, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { RowButton } from "@/components/ui/row";
import { Textarea } from "@/components/ui/textarea";
import { dispatchOpen, dispatchPill, dispatchReason, plainMentions } from "@/components/notes/commentLabels";
import { relativeTime } from "@/connectorSurface";
import { CommentError, type WebAnchor, type WebComment, type WebComments, type WebThread } from "./comments";

const MAX_BODY = 4000;

export interface RailActions {
  add: (body: { body: string; thread_id?: string; anchor?: WebAnchor; send_to_agent?: boolean }) => Promise<unknown>;
  resolve: (threadId: string, resolved: boolean) => Promise<unknown>;
  dispatch: (commentId: string) => Promise<unknown>;
}

export interface CommentRailProps {
  comments: WebComments;
  /** Where each thread's quote is in the page as it reads now. */
  placed: ReadonlyMap<string, number>;
  draft: WebAnchor | null;
  active: string | null;
  actions: RailActions;
  /** Read the threads again after a change. */
  onChanged: () => void;
  onActivate: (threadId: string) => void;
  onCancelDraft: () => void;
  onClose: () => void;
}

function Composer({ label, submit, canAsk, autoFocus, onSubmit, onCancel }: { label: string; submit: string; canAsk: boolean; autoFocus?: boolean; onSubmit: (body: string, ask: boolean) => Promise<boolean>; onCancel?: () => void }) {
  const [body, setBody] = useState("");
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    const sent = await onSubmit(body, ask);
    setBusy(false);
    if (sent) {
      setBody("");
      setAsk(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <Textarea
        aria-label={label}
        placeholder={label}
        value={body}
        maxLength={MAX_BODY}
        rows={2}
        autoFocus={autoFocus}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void send();
          }
          if (event.key === "Escape" && onCancel) onCancel();
        }}
      />
      <div className="flex items-center gap-2">
        {canAsk && (
          <label className="flex items-center gap-1.5 text-meta text-muted-foreground">
            <Checkbox checked={ask} onCheckedChange={(checked) => setAsk(checked === true)} aria-label="Ask the agent to answer" />
            Ask the agent
          </label>
        )}
        <span className="ml-auto flex items-center gap-1">
          {onCancel && (
            <Button variant="ghost" size="compact" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button type="submit" size="compact" disabled={!body.trim() || busy}>
            {submit}
          </Button>
        </span>
      </div>
    </form>
  );
}

function Quote({ anchor, detached }: { anchor: WebAnchor; detached?: boolean }) {
  return (
    <blockquote className="m-0 line-clamp-3 border-l-2 border-warning/60 pl-2 text-meta text-muted-foreground">
      {detached && <span className="mr-1 font-medium text-foreground">Not on the page now:</span>}
      {anchor.exact}
    </blockquote>
  );
}

function Comment({ comment }: { comment: WebComment }) {
  return (
    <li className="flex flex-col gap-0.5">
      <span className="flex items-baseline gap-1.5 text-meta">
        {comment.actor.startsWith("agent:") && <Bot size={12} aria-hidden="true" className="self-center text-muted-foreground" />}
        <span className="font-medium text-foreground">{comment.label}</span>
        <span className="text-faint">{relativeTime(comment.created_at)}</span>
      </span>
      <p className="m-0 whitespace-pre-wrap break-words text-ui text-foreground">
        {comment.deleted ? <span className="italic text-muted-foreground">Deleted</span> : plainMentions(comment.body)}
      </p>
    </li>
  );
}

function Thread({ thread, comments, detached, active, run, actions, onActivate }: { thread: WebThread; comments: WebComments; detached: boolean; active: boolean; run: (work: () => Promise<unknown>) => Promise<boolean>; actions: RailActions; onActivate: () => void }) {
  const [replying, setReplying] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const starter = thread.comments[0];
  const canResolve = comments.can_resolve_any || (comments.can_comment && Boolean(starter?.mine));
  const open = thread.dispatch !== null && (thread.dispatch.waiting_for_owner || dispatchOpen(thread.dispatch.status));
  const last = thread.comments.filter((comment) => !comment.deleted).at(-1);
  if (thread.resolved && !unfolded) {
    return (
      <li>
        <RowButton size="sm" tone="muted" onClick={() => setUnfolded(true)}>
          <Check size={12} aria-hidden="true" />
          Resolved{thread.resolved_by_name ? ` by ${thread.resolved_by_name}` : ""}: {plainMentions(starter?.body ?? "").slice(0, 60)}
        </RowButton>
      </li>
    );
  }
  const pill = thread.dispatch ? dispatchPill(thread.dispatch.status, thread.dispatch.waiting_for_owner, thread.dispatch.waiting_for_you) : null;
  const reason = thread.dispatch ? dispatchReason(thread.dispatch.status, thread.dispatch.error_code) : null;
  return (
    <li>
      <article aria-label={`Thread by ${starter?.label ?? "someone"}`} aria-current={active || undefined} onClick={onActivate} className={`flex flex-col gap-2 rounded-panel p-2.5 ring-1 ${active ? "ring-ring" : "ring-border"}`}>
        {thread.anchor && <Quote anchor={thread.anchor} detached={detached} />}
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {thread.comments.map((comment) => (
            <Comment key={comment.id} comment={comment} />
          ))}
        </ul>
        {thread.dispatch && pill && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant={pill.tone}>
              {pill.label}
            </Badge>
            <span className="text-micro text-faint">asked by {thread.dispatch.requested_by_name}</span>
            {thread.dispatch.waiting_for_you && <span className="w-full text-micro text-muted-foreground">Open the page in Bridge to choose how your agent answers.</span>}
            {reason && <span className="w-full text-micro text-muted-foreground">{reason}</span>}
          </div>
        )}
        {replying ? (
          <Composer
            label="Reply"
            submit="Reply"
            canAsk={comments.can_send_to_agent && !open}
            autoFocus
            onCancel={() => setReplying(false)}
            onSubmit={async (body, ask) => {
              const sent = await run(() => actions.add({ body, thread_id: thread.thread_id, ...(ask ? { send_to_agent: true } : {}) }));
              if (sent) setReplying(false);
              return sent;
            }}
          />
        ) : (
          <div className="flex flex-wrap items-center gap-1">
            {comments.can_comment && !thread.resolved && (
              <Button size="compact" variant="ghost" onClick={() => setReplying(true)}>
                <MessageSquare aria-hidden="true" />
                Reply
              </Button>
            )}
            {comments.can_send_to_agent && !open && !thread.resolved && last && (
              <Button size="compact" variant="ghost" onClick={() => void run(() => actions.dispatch(last.id))}>
                <Bot aria-hidden="true" />
                Send to agent
              </Button>
            )}
            {canResolve &&
              (thread.resolved ? (
                <Button size="compact" variant="ghost" onClick={() => void run(() => actions.resolve(thread.thread_id, false))}>
                  <RotateCcw aria-hidden="true" />
                  Reopen
                </Button>
              ) : (
                <Button size="compact" variant="ghost" onClick={() => void run(() => actions.resolve(thread.thread_id, true))}>
                  <Check aria-hidden="true" />
                  Resolve
                </Button>
              ))}
          </div>
        )}
      </article>
    </li>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <h3 className="m-0 text-meta font-medium text-muted-foreground">{label}</h3>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">{children}</ul>
    </section>
  );
}

export function CommentRail({ comments, placed, draft, active, actions, onChanged, onActivate, onCancelDraft, onClose }: CommentRailProps) {
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
      return true;
    } catch (caught) {
      setError(caught instanceof CommentError ? caught.message : "Couldn't save that. Try again.");
      // Saved without the agent's answer: the composer clears all the same.
      return caught instanceof CommentError && caught.saved;
    } finally {
      onChanged();
    }
  };
  // A quote the page no longer has (resolved ones stay with the rest).
  const detached = (thread: WebThread) => thread.anchor !== null && !thread.resolved && !placed.has(thread.thread_id);
  // Page order: anchored threads where their quote is, the rest after.
  const onPage = comments.threads.filter((thread) => !detached(thread)).sort((a, b) => (placed.get(a.thread_id) ?? Infinity) - (placed.get(b.thread_id) ?? Infinity));
  const gone = comments.threads.filter(detached);
  const open = comments.threads.filter((thread) => !thread.resolved).length;
  const item = (thread: WebThread) => (
    <Thread key={thread.thread_id} thread={thread} comments={comments} detached={detached(thread)} active={thread.thread_id === active} run={run} actions={actions} onActivate={() => onActivate(thread.thread_id)} />
  );
  return (
    // Always in the window, wherever the reader has scrolled: a sheet from the
    // bottom on a phone, a panel under the bar on anything wider.
    <aside
      aria-label="Comments"
      data-comment-skip=""
      className="fixed inset-x-0 bottom-0 z-30 flex max-h-[75dvh] flex-col gap-3 overflow-y-auto rounded-t-panel border-t border-border bg-background p-4 shadow-lg sm:top-12 sm:left-auto sm:max-h-none sm:w-80 sm:rounded-none sm:border-t-0 sm:border-l md:shadow-none print:hidden"
    >
      <header className="flex items-center gap-2">
        <h2 className="m-0 text-body font-semibold text-foreground">Comments</h2>
        {open > 0 && <span className="text-meta text-muted-foreground">{open}</span>}
        <Button size="icon-compact" variant="ghost" aria-label="Close comments" className="ml-auto" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </header>
      {error && (
        <p role="alert" className="m-0 text-meta text-destructive">
          {error}
        </p>
      )}
      {comments.can_comment &&
        (draft ? (
          <div className="flex flex-col gap-2 rounded-panel p-2.5 ring-1 ring-ring">
            <Quote anchor={draft} />
            <Composer
              label="Comment on this passage"
              submit="Comment"
              canAsk={comments.can_send_to_agent}
              autoFocus
              onCancel={onCancelDraft}
              onSubmit={async (body, ask) => {
                const sent = await run(() => actions.add({ body, anchor: draft, ...(ask ? { send_to_agent: true } : {}) }));
                if (sent) onCancelDraft();
                return sent;
              }}
            />
          </div>
        ) : (
          <Composer label="Comment on the page" submit="Comment" canAsk={comments.can_send_to_agent} onSubmit={(body, ask) => run(() => actions.add({ body, ...(ask ? { send_to_agent: true } : {}) }))} />
        ))}
      {onPage.length > 0 && <Group label="Threads">{onPage.map(item)}</Group>}
      {gone.length > 0 && <Group label="Detached">{gone.map(item)}</Group>}
      {comments.threads.length === 0 && !draft && (
        <p className="m-0 text-meta text-muted-foreground">{comments.can_comment ? "No comments yet. Select text and choose Comment to start a thread on it." : "No comments yet."}</p>
      )}
    </aside>
  );
}
