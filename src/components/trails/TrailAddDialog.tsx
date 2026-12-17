import { useEffect, useRef, useState, useLayoutEffect, type ComponentType, type FormEvent } from "react";
import { CircleDot, FileText, GitPullRequest, MessagesSquare, Plus, Search, Send } from "lucide-react";
import { APP_GLYPHS } from "@/apps/registry";
import type { TrailCandidate, TrailMemberKind, TrailMemberRef, TrailSummary } from "@/protocol/generated/protocol";
import { bridgeApi } from "@/api";
import { friendlyError } from "@/errors";
import { Dialog, DialogPopup } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { HarnessMark } from "@/components/harnessMarks";
import { SkeletonText } from "@/components/ui/skeleton";
import { whenLabel } from "@/trails";
import { clsx as cn } from "clsx";
import { RowButton } from "@/components/ui/row";
import { Input } from "@/components/ui/input";
import { SegmentedGroup, SegmentedItem } from "@/components/ui/segmented";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { useResetOnChange } from "../../useResetOnChange";

const KINDS: { kind: TrailMemberKind; label: string; plural: string; icon: ComponentType<{ className?: string }> }[] = [
  { kind: "note", label: "Note", plural: "notes", icon: FileText },
  { kind: "session", label: "Chat", plural: "chats", icon: MessagesSquare },
  { kind: "pullRequest", label: "Pull request", plural: "pull requests", icon: GitPullRequest },
  { kind: "outgoing", label: "Draft", plural: "drafts", icon: Send },
  { kind: "issue", label: "Issue", plural: "issues", icon: CircleDot },
];


/** One field: the issue's link, `owner/repo#12`, or `#12` when the trail has
 * a project. The core reads it from GitHub; a refusal shows here. */
function AddIssueForm({ hasProject, onAdd }: { hasProject: boolean; onAdd: (reference: string) => Promise<void> }) {
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!reference.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try { await onAdd(reference.trim()); setReference(""); }
    catch (cause) { setError(friendlyError(cause, "Couldn't add that issue.")); }
    finally { setBusy(false); }
  }
  return (
    <form onSubmit={submit} aria-label="Add issue">
      <div className="flex items-center gap-2">
        <Input
          className="min-w-0 flex-1"
          autoFocus
          value={reference}
          onChange={event => setReference(event.target.value)}
          placeholder={hasProject ? "Issue link, owner/repo#12, or #12" : "Issue link or owner/repo#12"}
          aria-label="Issue"
        />
        <Button loading={busy} type="submit" disabled={!reference.trim() || busy}>Add</Button>
      </div>
      <p className="mt-2 text-meta text-muted-foreground">Bridge reads the issue from GitHub, and keeps its pull requests in step.</p>
      {error && <p role="alert" className="mt-2 text-meta text-destructive">{error}</p>}
    </form>
  );
}

/** A title, then a page on the trail, opened in Notes. */
function NewNoteForm({ onCreate }: { onCreate: (title: string) => Promise<void> }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try { await onCreate(title.trim()); }
    catch (cause) { setError(friendlyError(cause, "Couldn't make the note.")); setBusy(false); }
  }
  return (
    <form onSubmit={submit} aria-label="New note on this trail" className="rounded-panel bg-card p-3">
      <div className="flex items-center gap-2">
        <Input className="min-w-0 flex-1" value={title} maxLength={120} onChange={event => setTitle(event.target.value)} placeholder="New note title" aria-label="New note title" />
        <Button type="submit" disabled={!title.trim() || busy}><Plus aria-hidden="true" />New note</Button>
      </div>
      <p className="mt-2 text-meta text-muted-foreground">Makes a page on this trail and opens it in Notes.</p>
      {error && <p role="alert" className="mt-2 text-meta text-destructive">{error}</p>}
    </form>
  );
}

function CandidateRow({ candidate, icon: Icon, busy, onPick }: { candidate: TrailCandidate; icon: ComponentType<{ className?: string }>; busy: boolean; onPick: () => void }) {
  const elsewhere = candidate.onTrailTitle ?? (candidate.onTrailId ? "another trail" : undefined);
  return (
    <li>
      <RowButton size="bare" tone="default" shape="card"
        disabled={busy || Boolean(elsewhere)}
        onClick={onPick}
        aria-label={elsewhere ? `${candidate.title}, on the trail “${elsewhere}”` : `Add ${candidate.title}`}><span className="group flex w-full items-center gap-3 px-3 py-2">
        <span className="flex size-5 shrink-0 items-center justify-center">
          {candidate.harness ? <HarnessMark harness={candidate.harness} size={13} /> : <Icon className="size-3.5 text-muted-foreground" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate text-ui", elsewhere ? "text-muted-foreground" : "text-foreground")}>{candidate.title}</span>
          <span className="block truncate text-meta text-faint">
            {elsewhere ? `On “${elsewhere}”` : [candidate.detail, whenLabel(candidate.at)].filter(Boolean).join(" · ")}
          </span>
        </span>
        {!elsewhere && <Plus className="size-3.5 shrink-0 text-faint opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden="true" />}
      </span></RowButton>
    </li>
  );
}

/** Put a note, chat, pull request, draft or issue on the trail by hand, or
 * start a new note on it. Stays open so several can go on in a row. */
export function TrailAddDialog({ trail, initialKind = "note", onAdd, onAddIssue, onCreateNote, onClose }: {
  trail: TrailSummary;
  initialKind?: TrailMemberKind;
  /** Rejects with the core's reason, shown in the dialog. */
  onAdd: (member: TrailMemberRef) => Promise<void>;
  onAddIssue: (reference: string) => Promise<void>;
  /** Make a page on the trail and open it; the dialog closes. */
  onCreateNote: (title: string) => Promise<void>;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<TrailMemberKind>(initialKind);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<TrailCandidate[] | null>(null);
  const [error, setError] = useState<string>();
  const [added, setAdded] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const request = useRef(0);
  const meta = KINDS.find(item => item.kind === kind)!;

  // A new list query clears the old list before it paints; the request
  // counter moves in that commit, so an older answer never lands.
  useResetOnChange([trail.id, kind, query, reload], () => { if (kind !== "issue") setCandidates(null); });
  useLayoutEffect(() => { if (kind !== "issue") request.current += 1; }, [trail.id, kind, query, reload]);
  useEffect(() => {
    if (kind === "issue") return;
    const id = request.current;
    const timer = window.setTimeout(() => {
      bridgeApi.listTrailCandidates(trail.id, kind, query)
        .then(result => { if (id === request.current) { setCandidates(result.candidates); setError(undefined); } })
        .catch(cause => { if (id === request.current) { setCandidates([]); setError(friendlyError(cause, "Couldn't load the list. Try again.")); } });
    }, query ? 150 : 0);
    return () => window.clearTimeout(timer);
  }, [trail.id, kind, query, reload]);

  function choose(next: TrailMemberKind) {
    if (next === kind) return;
    setKind(next);
    setQuery("");
    setError(undefined);
  }

  async function pick(candidate: TrailCandidate) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onAdd(candidate.member);
      setAdded(`Added “${candidate.title}”.`);
      setReload(value => value + 1);
    } catch (cause) {
      setError(friendlyError(cause, `Couldn't add “${candidate.title}”.`));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
      <DialogPopup aria-label={`Add to ${trail.title}`} className="max-w-lg">
        <div className="flex min-h-0 flex-col gap-4 p-5">
          <div className="flex items-center gap-2 pr-8">
            <APP_GLYPHS.trails className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <h2 className="truncate text-ui font-medium text-foreground">Add to “{trail.title}”</h2>
          </div>
          <SegmentedGroup tabs label="What to add" className="self-start">
            {KINDS.map(item => (
              <SegmentedItem key={item.kind} tab active={kind === item.kind} onClick={() => choose(item.kind)}>
                <item.icon className="size-3" aria-hidden="true" />{item.label}
              </SegmentedItem>
            ))}
          </SegmentedGroup>

          <div role="tabpanel" aria-label={meta.label} className="flex min-h-80 flex-col gap-3">
            {kind === "issue" ? (
              <AddIssueForm hasProject={Boolean(trail.workspaceId)} onAdd={async reference => { await onAddIssue(reference); setAdded("Added the issue."); }} />
            ) : (
              <>
                {kind === "note" && <NewNoteForm onCreate={onCreateNote} />}
                <InputGroup>
                  <InputGroupAddon><Search className="size-3.5" aria-hidden="true" /></InputGroupAddon>
                  <InputGroupInput
                    autoFocus={kind !== "note"}
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    placeholder={`Search ${meta.plural}`}
                    aria-label={`Search ${meta.plural}`}
                  />
                </InputGroup>
                {!candidates && <SkeletonText lines={4} />}
                {candidates && candidates.length === 0 && !error && (
                  <p className="px-1 py-2 text-ui text-muted-foreground">{query.trim() ? `No ${meta.plural} match “${query.trim()}”.` : `No ${meta.plural} to add.`}</p>
                )}
                {candidates && candidates.length > 0 && (
                  <ul className="-mx-2 max-h-72 overflow-y-auto" aria-label={meta.plural}>
                    {candidates.map(candidate => (
                      <CandidateRow key={`${candidate.member.kind}:${candidate.member.ref}`} candidate={candidate} icon={meta.icon} busy={busy} onPick={() => void pick(candidate)} />
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
          {added && <p role="status" className="text-meta text-muted-foreground">{added}</p>}
          {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
