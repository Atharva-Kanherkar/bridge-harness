import { useState, type FormEvent } from "react";
import { Archive, CircleAlert, CircleCheck, Plus } from "lucide-react";
import type { TrailSummary } from "@/protocol/generated/protocol";
import { APP_GLYPHS } from "@/apps/registry";
import { groupTrails, stageLabel } from "@/trails";
import { friendlyError } from "@/errors";
import { AppScreen } from "@/components/AppScreen";
import { HarnessMark } from "@/components/harnessMarks";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SelectField } from "@/components/ui/select";
import { STAGE_ICON, StageBar, riseDelay } from "./TrailParts";
import { TrailListSkeleton } from "./TrailSkeletons";

export type TrailWorkspace = { id: string; title: string };

function relative(at: string, now = Date.now()): string {
  const then = new Date(at).getTime();
  if (Number.isNaN(then)) return "";
  const minutes = Math.round((now - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

function NewTrailForm({ workspaces, defaultWorkspaceId, onCreate, onCancel }: {
  workspaces: TrailWorkspace[];
  defaultWorkspaceId?: string | null;
  onCreate: (title: string, workspaceId: string | null) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [workspaceId, setWorkspaceId] = useState<string>(defaultWorkspaceId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true); setError(undefined);
    try { await onCreate(title.trim(), workspaceId || null); }
    catch (cause) { setError(friendlyError(cause, "Couldn't start the trail.")); }
    finally { setBusy(false); }
  }
  return (
    <form onSubmit={submit} className="mb-8 border-b border-foreground/8 pb-6" aria-label="New trail">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="min-w-0 flex-1"
          autoFocus
          value={title}
          onChange={event => setTitle(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape") onCancel(); }}
          maxLength={120}
          placeholder="What is this piece of work?"
          aria-label="Trail title"
        />
        <SelectField
          label="Project"
          value={workspaceId}
          onChange={setWorkspaceId}
          options={[{ value: "", label: "No project" }, ...workspaces.map(workspace => ({ value: workspace.id, label: workspace.title }))]}
          className="max-w-48"
        />
        <Button type="submit" disabled={!title.trim() || busy}>Create</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
      {error && <p role="alert" className="mt-2 text-meta text-destructive">{error}</p>}
    </form>
  );
}

function TrailRow({ trail, workspaceTitle, order, onOpen }: { trail: TrailSummary; workspaceTitle?: string; order: number; onOpen: () => void }) {
  const last = trail.needsYouReason ?? (trail.lastEvent ? `${trail.lastEvent.title} · ${relative(trail.lastEvent.at)}` : "Nothing on it yet");
  const shipped = trail.state === "shipped";
  return (
    <li className="trail-rise border-b border-foreground/8 last:border-0" style={riseDelay(order)}>
      <ListRow className="min-h-[84px]"
        icon={shipped ? CircleCheck : STAGE_ICON[trail.stage - 1] ?? APP_GLYPHS.trails}
        title={trail.title}
        description={`${workspaceTitle ? `${workspaceTitle} · ` : ""}${last}`}
        onOpen={onOpen}
        end={<>
          <span className="mr-3 hidden items-center gap-1.5 @min-[540px]/main:flex">
            {trail.harnesses.map(item => <HarnessMark key={item.harness} harness={item.harness} size={14} />)}
          </span>
          {!shipped && <span className="hidden w-32 @min-[760px]/main:block">
            {stageLabel(trail.stage)}
            <StageBar stage={trail.stage} state={trail.state} className="mt-2" />
          </span>}
        </>} />
    </li>
  );
}

export function TrailsList({ trails, loading, error, workspaces, defaultWorkspaceId, showArchived, onToggleArchived, onOpen, onCreate }: {
  trails: TrailSummary[] | null;
  loading: boolean;
  error?: string;
  workspaces: TrailWorkspace[];
  defaultWorkspaceId?: string | null;
  showArchived: boolean;
  onToggleArchived: () => void;
  onOpen: (trailId: string) => void;
  onCreate: (title: string, workspaceId: string | null) => Promise<void>;
}) {
  const [creating, setCreating] = useState(false);
  const titleOf = (id?: string | null) => workspaces.find(workspace => workspace.id === id)?.title;
  const sections = trails ? groupTrails(trails) : [];
  const archived = trails?.filter(trail => trail.archivedAt) ?? [];
  // One count across the sections, so the rows cascade top to bottom: each
  // section starts where the one above it ended.
  const sectionOrder: number[] = [];
  let order = 0;
  for (const section of sections) {
    sectionOrder.push(order);
    order += section.trails.length;
  }
  const archivedToggle = trails && (archived.length > 0 || showArchived) && <Button variant="ghost" onClick={onToggleArchived} aria-pressed={showArchived}>
    <Archive aria-hidden="true" />{showArchived ? "Hide archived" : "Archived"}
  </Button>;
  return (
    <AppScreen app="trails" actions={<Button onClick={() => setCreating(true)}><Plus aria-hidden="true" />New trail</Button>}>
      {creating && (
        <NewTrailForm
          workspaces={workspaces}
          defaultWorkspaceId={defaultWorkspaceId}
          onCancel={() => setCreating(false)}
          onCreate={async (title, workspaceId) => { await onCreate(title, workspaceId); setCreating(false); }}
        />
      )}
      {error && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{error}</AlertTitle></Alert>}
      {!trails && loading && <TrailListSkeleton />}
      {trails && sections.length === 0 && !creating && (
        <PaneState icon={APP_GLYPHS.trails} title="No trails yet" action={<><Button variant="outline" onClick={() => setCreating(true)}><Plus aria-hidden="true" />Start a trail</Button>{archivedToggle}</>}>
          Start one for a piece of work, or add a chat to a trail from its menu. Its pull requests, drafts and notes follow it.
        </PaneState>
      )}
      {sections.map((section, sectionIndex) => (
        <section key={section.state} className="mb-12" aria-label={section.label}>
          {sectionIndex === 0
            ? <ScreenHeading title={section.label} className="mb-2" action={archivedToggle} />
            : <SectionHeading title={section.label} count={section.trails.length} />}
          <ul>
            {section.trails.map((trail, index) => <TrailRow key={trail.id} trail={trail} order={sectionOrder[sectionIndex] + index} workspaceTitle={titleOf(trail.workspaceId)} onOpen={() => onOpen(trail.id)} />)}
          </ul>
        </section>
      ))}
      {trails && showArchived && (
        <section aria-label="Archived">
          <SectionHeading title="Archived" count={archived.length} />
          {archived.length === 0 && <p className="py-3 text-ui text-foreground/65">No archived trails.</p>}
          <ul>
            {archived.map((trail, index) => <TrailRow key={trail.id} trail={trail} order={index} workspaceTitle={titleOf(trail.workspaceId)} onOpen={() => onOpen(trail.id)} />)}
          </ul>
        </section>
      )}
    </AppScreen>
  );
}
