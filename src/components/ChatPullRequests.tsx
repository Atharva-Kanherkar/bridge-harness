import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { CircleCheck, CircleDashed, CircleDot, CircleMinus, CircleX, GitMerge, GitPullRequestArrow, GitPullRequestClosed, Link2, Plus } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { cn } from "@/lib/utils";
import type { SessionPullRequest } from "../protocol/generated/protocol";
import {
  announcement,
  chatPrKey,
  chatPrStatus,
  eventTouches,
  refreshInterval,
  type ChatPrPhase,
  type CheckTone,
} from "../chatPullRequests";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

// A chat's pull requests, kept live after the turn ends: CI runs, fails,
// passes, the PR merges, and none of it appends a message to the transcript.
// The server poller does the GitHub work; this hook only re-reads it on the
// poller's events, on focus, and on a bounded cadence until every PR is
// terminal. The composer shelf and the Work pane draw what it returns.

type ChatPrState = {
  sessionId?: string;
  prs: SessionPullRequest[];
  loaded: boolean;
  refreshing: boolean;
  /** A failed read of the whole list; per-row outages arrive as `stale`. */
  error?: string;
};

const EMPTY_PRS: SessionPullRequest[] = [];

export function useChatPullRequests(
  sessionId: string | undefined,
  workspaceId: string | undefined,
  snapshot: SessionPullRequest[] = EMPTY_PRS,
) {
  const [state, setState] = useState<ChatPrState>();
  // The sidebar already reads persisted snapshots without contacting GitHub.
  // Use them even if they arrive after the live read starts. A successful
  // empty response is authoritative, and a different chat's state never is.
  const current = state?.sessionId === sessionId ? state : undefined;
  const prs = current?.loaded ? current.prs : snapshot;
  const sessionRef = useRef(sessionId);
  const prsRef = useRef(prs);
  useEffect(() => { prsRef.current = prs; }, [prs]);

  // Only coalesce requests within this visit. A previous chat can still be
  // waiting on GitHub when the user switches chats, even back to the same id.
  const inflight = useRef<{ queued: boolean | null } | null>(null);
  const load = useCallback(async function load(refresh: boolean): Promise<void> {
    if (!sessionId || sessionRef.current !== sessionId) return;
    if (inflight.current) {
      inflight.current.queued = (inflight.current.queued ?? false) || refresh;
      return;
    }
    const request: { queued: boolean | null } = { queued: null };
    inflight.current = request;
    try {
      const result = await bridgeApi.githubSessionPrs(sessionId, refresh);
      if (inflight.current !== request) return;
      setState({ sessionId, prs: result.pullRequests, loaded: true, refreshing: false });
    } catch (value) {
      if (inflight.current !== request) return;
      const error = friendlyError(value, "Couldn't load this chat's pull requests.");
      setState(previous => previous?.sessionId === sessionId
        ? { ...previous, refreshing: false, error }
        : { sessionId, prs: EMPTY_PRS, loaded: false, refreshing: false, error });
    } finally {
      if (inflight.current === request) {
        inflight.current = null;
        if (request.queued !== null) void load(request.queued);
      }
    }
  }, [sessionId]);

  useEffect(() => {
    sessionRef.current = sessionId;
    // oxlint-disable-next-line react/set-state-in-effect -- load only sets state after awaiting the GitHub response
    void load(true);
    return () => {
      sessionRef.current = undefined;
      inflight.current = null;
    };
  }, [sessionId, load]);

  const reload = useCallback((refresh: boolean) => {
    if (refresh) setState(previous => previous && { ...previous, refreshing: true });
    return load(refresh);
  }, [load]);

  useEffect(() => {
    if (!sessionId) return;
    const unlisten: Array<Promise<() => void>> = [
      bridgeApi.onGithubSessionPrsChanged(payload => { if (payload.sessionId === sessionId) void load(false); }),
      bridgeApi.onGithubChecksChanged(payload => {
        if (payload.workspaceId === workspaceId && eventTouches(prsRef.current, payload.number)) void load(false);
      }),
      bridgeApi.onGithubCiFinished(payload => {
        if (payload.workspaceId === workspaceId && eventTouches(prsRef.current, payload.number)) void load(false);
      }),
    ];
    const onFocus = () => { if (document.visibilityState === "visible") void reload(true); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      for (const pending of unlisten) void pending.then(stop => stop());
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [sessionId, workspaceId, load, reload]);

  const interval = refreshInterval(prs);
  useEffect(() => {
    if (interval === null) return;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void load(false); }, interval);
    return () => window.clearInterval(timer);
  }, [interval, load]);

  const attach = useCallback(async (reference: string) => {
    if (!sessionId) throw new Error("Open a chat first.");
    const result = await bridgeApi.githubAttachPr(sessionId, reference);
    await load(false);
    return result;
  }, [load, sessionId]);

  return { prs, loaded: current?.loaded ?? false, refreshing: current?.refreshing ?? !!sessionId, error: current?.error, reload, attach };
}

/** Pull requests linked to chats, keyed by session id. */
export type SidebarPullRequests = Readonly<Record<string, SessionPullRequest[]>>;

const SIDEBAR_FOCUS_THROTTLE_MS = 60_000;
const SIDEBAR_OPEN_INTERVAL_MS = 120_000;

/**
 * Every chat's linked PRs for the chat list. The first read is snapshot-only
 * (no `gh`), so rows paint at once; a refresh then re-reads only open PRs.
 * Poller events and focus refresh again, and an interval keeps open PRs moving
 * while any remain. Merged and closed PRs are never re-read.
 */
export function useSidebarPullRequests(): SidebarPullRequests {
  const [byChat, setByChat] = useState<SidebarPullRequests>({});
  const numbers = useRef(new Set<number>());
  const inflight = useRef(false);
  const queued = useRef<boolean | null>(null);
  const lastRefresh = useRef(0);

  const load = useCallback(async function load(refresh: boolean): Promise<void> {
    if (inflight.current) { queued.current = (queued.current ?? false) || refresh; return; }
    inflight.current = true;
    if (refresh) lastRefresh.current = Date.now();
    try {
      const result = await bridgeApi.githubSidebarPrs(refresh);
      const next: Record<string, SessionPullRequest[]> = {};
      numbers.current = new Set();
      for (const chat of result.chats) {
        next[chat.sessionId] = chat.pullRequests;
        for (const pr of chat.pullRequests) numbers.current.add(pr.number);
      }
      setByChat(next);
    } catch {
      // Keep the last known chips: the list is a hint, never a blocker.
    } finally {
      inflight.current = false;
      if (queued.current !== null) { const refreshNext = queued.current; queued.current = null; void load(refreshNext); }
    }
  }, []);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- load sets state only from its answer, after an await
    void load(false).then(() => load(true));
    const touches = (payload: { number: number }) => { if (numbers.current.has(payload.number)) void load(true); };
    const unlisten: Array<Promise<() => void>> = [
      bridgeApi.onGithubSessionPrsChanged(() => { void load(false); }),
      bridgeApi.onGithubChecksChanged(touches),
      bridgeApi.onGithubCiFinished(touches),
    ];
    const onFocus = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRefresh.current >= SIDEBAR_FOCUS_THROTTLE_MS) void load(true);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      for (const pending of unlisten) void pending.then(stop => stop());
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [load]);

  const anyOpen = Object.values(byChat).some(prs => prs.some(pr => pr.state === "open"));
  useEffect(() => {
    if (!anyOpen) return;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void load(true); }, SIDEBAR_OPEN_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [anyOpen, load]);

  return byChat;
}

// ── check vocabulary ────────────────────────────────────────────────────────

export const CHECK_ICON: Record<CheckTone, { icon: typeof CircleCheck; className: string; label: string }> = {
  failed: { icon: CircleX, className: "text-destructive", label: "Failed" },
  running: { icon: CircleDot, className: "text-warning github-check-live", label: "Running" },
  queued: { icon: CircleDashed, className: "text-muted-foreground", label: "Queued" },
  passed: { icon: CircleCheck, className: "text-success", label: "Passed" },
  skipped: { icon: CircleMinus, className: "text-muted-foreground/70", label: "Skipped" },
};

// ── the glyph ───────────────────────────────────────────────────────────────

/**
 * A PR at 16px, the same in the shelf, the Work pane and anywhere else a PR is
 * one row: a failing PR is a red circle-x, merged and closed are their GitHub
 * marks, and an open PR is a ring whose arcs are its checks (running breathes,
 * passed is green, skipped is a faint grey). No checks yet is a dashed track.
 */
export function PullRequestGlyph({ pr, size = 16, className }: { pr: SessionPullRequest; size?: number; className?: string }) {
  const status = chatPrStatus(pr);
  if (pr.state === "merged") return <GitMerge size={size - 2} strokeWidth={2} className={cn("shrink-0 text-pr-merged", className)} aria-hidden="true" />;
  if (pr.state === "closed") return <GitPullRequestClosed size={size - 2} strokeWidth={2} className={cn("shrink-0 text-pr-closed", className)} aria-hidden="true" />;
  if (status.phase === "conflicts") return <GitPullRequestArrow size={size - 2} strokeWidth={2} className={cn("shrink-0 text-destructive", className)} aria-hidden="true" data-pr-glyph="conflicts" />;
  if (status.phase === "failing") return <CircleX size={size} strokeWidth={2} className={cn("shrink-0 text-destructive", className)} aria-hidden="true" />;
  const { checks } = pr;
  const stroke = 2.25;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const arcs = checks.total === 0 ? [] : [
    { value: checks.inProgress, className: "stroke-warning github-check-live" },
    { value: checks.passed, className: "stroke-success" },
    { value: checks.skipped + checks.cancelled, className: "stroke-foreground/25" },
  ].filter(arc => arc.value > 0);
  const gap = arcs.length > 1 ? 1.2 : 0;
  let offset = 0;
  return <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={cn("shrink-0 -rotate-90", className)} aria-hidden="true" data-pr-glyph={status.phase}>
    <circle cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={stroke} className={cn("stroke-foreground/[0.12]", checks.total === 0 && "[stroke-dasharray:2_2.5]")} />
    {arcs.map((arc, index) => {
      const length = Math.max(3, (arc.value / checks.total) * circumference - gap);
      const element = <circle
        key={index}
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={`${length} ${circumference}`}
        strokeDashoffset={-offset}
        className={cn(arc.className, "transition-[stroke-dasharray,stroke-dashoffset] duration-500")}
      />;
      offset += (arc.value / checks.total) * circumference;
      return element;
    })}
  </svg>;
}

// ── attach ──────────────────────────────────────────────────────────────────

export function AttachPullRequest({ onAttach, variant = "inline" }: { onAttach: (reference: string) => Promise<unknown>; variant?: "inline" | "empty" }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inputId = useId();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!value.trim()) return;
    setBusy(true); setError(undefined);
    try {
      await onAttach(value.trim());
      setValue(""); setOpen(false);
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't attach that pull request."));
    } finally { setBusy(false); }
  };
  if (!open) {
    return <Button variant={variant === "empty" ? "dashed" : "quiet"} size="2xs" onClick={() => setOpen(true)} className="self-start">
      <Plus aria-hidden="true" /> Attach a pull request
    </Button>;
  }
  return <form onSubmit={submit} className="animate-page-mount flex flex-col gap-1.5 rounded-panel border border-border bg-card p-2 shadow-sm">
    <label htmlFor={inputId} className="sr-only">Pull request URL or number</label>
    <div className="flex items-center gap-1.5 text-meta">
      <Link2 size={13} className="ml-1 shrink-0 text-muted-foreground" aria-hidden="true" />
      <Input unstyled size="bare"
        id={inputId}
        autoFocus
        value={value}
        onChange={event => setValue(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape") { setOpen(false); setError(undefined); } }}
        placeholder="github.com/owner/repo/pull/123 or #123"
        className="m-1 min-w-0 flex-1"
        aria-invalid={!!error}
        aria-describedby={error ? `${inputId}-error` : undefined}
        disabled={busy}
      />
      <Button variant="default" size="xs" type="submit" disabled={busy || !value.trim()} loading={busy}>
        Attach
      </Button>
      <Button variant="quiet" size="xs" onClick={() => { setOpen(false); setError(undefined); }}>Cancel</Button>
    </div>
    {error && <p id={`${inputId}-error`} role="alert" className="px-1 text-caption text-destructive">{error}</p>}
  </form>;
}

// ── announcements ───────────────────────────────────────────────────────────

/** The live region's text changes only on a phase transition, so a poll that
 * lands the same state stays silent. */
export function useStatusAnnouncements(prs: SessionPullRequest[]) {
  const phases = useRef(new Map<string, ChatPrPhase>());
  const [spoken, setSpoken] = useState("");
  useEffect(() => {
    const lines: string[] = [];
    for (const pr of prs) {
      const key = chatPrKey(pr);
      const line = announcement(phases.current.get(key), pr);
      if (line) lines.push(line);
      phases.current.set(key, chatPrStatus(pr).phase);
    }
    // The phases a poll moved from live in a ref the effect advances, so the
    // line is known only here, after the commit that showed the new phase.
    // oxlint-disable-next-line react/set-state-in-effect -- the announcement is a diff against the last committed phases
    if (lines.length > 0) setSpoken(lines.join(" "));
  }, [prs]);
  return spoken;
}
