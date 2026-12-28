import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DisclosureRow, Reveal } from "@/components/ui/disclosure";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import { SelectField } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { MemoryProject, MemoryRecord, MemoryStory } from "../../types";
import { useResetOnChange } from "../../useResetOnChange";
import type { Undo } from "../../useUndo";
import { relative } from "../UsageInsights";
import { ACCOUNT_SCOPE, bodyLength, day, KIND_OPTIONS, kindLabel, MAX_MEMORY_BODY_CHARS, reasonOf, rowKey, rowTitle } from "./model";
import { ChatName, LaterChats, Step, StorySkeleton, Timeline } from "./story";
import type { Stories } from "./useMemoryData";

/** What every row needs from the screen around it. */
export type MemoryView = {
  stories: Stories;
  undo: Undo;
  /** The one open row. */
  openId: string | null;
  setOpenId: (id: string | null) => void;
  projects: readonly MemoryProject[];
  /** The text of a memory that is on, by id. */
  bodyOf: (id: string) => string | undefined;
  /** Answers whether it was saved. */
  edit: (record: MemoryRecord, body: string, kind: string) => Promise<boolean>;
  move: (record: MemoryRecord, scopeKey: string) => void;
  forget: (record: MemoryRecord) => void;
};
export const MemoryViewContext = createContext<MemoryView | null>(null);

function useMemoryView(): MemoryView {
  const view = useContext(MemoryViewContext);
  if (!view) throw new Error("A memory row needs the Memory screen around it.");
  return view;
}

/** A row's buttons sit under the story's text, not under its line. */
const ACTIONS = "-ml-2 flex flex-wrap items-center gap-1 pt-3 pb-4 pl-7";

/** Where it came from, in the words that say how sure that is. */
function originOf(record: MemoryRecord, story: MemoryStory | null): string {
  const at = day(story?.source?.at ?? record.createdAt);
  if (story?.said) return `You said, ${at}`;
  if (record.provenance === "agent_proposal") return `An agent suggested it, ${at}`;
  if (record.provenance === "user_explicit") return story?.source ? `You saved it from a chat, ${at}` : `You added this yourself, ${at}`;
  return `Picked up from a chat, ${at}`;
}

function Story({ record, story }: { record: MemoryRecord; story: MemoryStory | null }) {
  const reason = story?.said ? undefined : reasonOf(record);
  const facts = [
    `Saved as a ${kindLabel(record.kind).toLowerCase()}`,
    ...(record.confidenceBps != null && record.provenance !== "user_explicit" ? [`${Math.round(record.confidenceBps / 100)}% sure`] : []),
  ].join(", ");
  const later = story?.chatCount ?? 0;
  const after = later > 0 ? `${later.toLocaleString()} later ${later === 1 ? "chat" : "chats"} already knew it`
    : record.status === "proposed" ? "No chat knows it until you say yes"
    : record.status === "expired" ? "No chat was given this"
    : story ? "No later chat has been given this yet" : "Couldn't check which chats knew it";
  return <Timeline label="Where this came from">
    <Step title={originOf(record, story)}>
      {story?.said && <p className="text-foreground"><q>{story.said}</q></p>}
      {reason && <p className="text-foreground">{reason}</p>}
      {story?.source && <p className="flex min-w-0 items-baseline gap-1 text-foreground/65">in <ChatName chat={story.source} /></p>}
    </Step>
    <Step title={after} index={1} last>
      {story && later > 0 && <LaterChats story={story} />}
      <p className="text-meta text-foreground/65">{facts}{record.supersedes && record.status !== "proposed" ? ". Replaced an earlier version" : ""}</p>
    </Step>
  </Timeline>;
}

/** Moves a memory between what every chat knows and what one project knows. */
function MoveMenu({ record }: { record: MemoryRecord }) {
  const view = useMemoryView();
  const places = [
    ...(record.scopeKey === ACCOUNT_SCOPE ? [] : [{ scopeKey: ACCOUNT_SCOPE, label: "Every chat" }]),
    ...view.projects.filter(project => project.scopeKey !== record.scopeKey).map(project => ({ scopeKey: project.scopeKey, label: project.name })),
  ];
  const menu = useMenuPanel<HTMLButtonElement>({ width: 260, height: 12 + places.length * 36, beside: true });
  // One that would replace another memory is answered first, where it is.
  if (places.length === 0 || (record.status === "proposed" && record.supersedes)) return null;
  return <>
    <Button ref={menu.triggerRef} variant="ghost" size="compact" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle}>
      Move<ChevronDown aria-hidden="true" className="-me-0.5 text-foreground/60 transition-[rotate] duration-150 ease-out-bridge in-aria-expanded:rotate-180" />
    </Button>
    <MenuPanel controller={menu} label="Move to">
      {places.map(place => <MenuItem key={place.scopeKey} label={place.label} ariaLabel={`Move to ${place.label}`} onClick={() => { menu.close(); view.move(record, place.scopeKey); }} />)}
    </MenuPanel>
  </>;
}

/** The text and type of a memory, changed in place. */
function Editor({ record, onDone }: { record: MemoryRecord; onDone: () => void }) {
  const view = useMemoryView();
  const [body, setBody] = useState(record.body);
  const [kind, setKind] = useState(record.kind);
  const [busy, setBusy] = useState(false);
  const length = bodyLength(body);
  const over = length > MAX_MEMORY_BODY_CHARS;
  const blocked = busy || length === 0 || over || (body.trim() === record.body.trim() && kind === record.kind);
  const save = async () => {
    setBusy(true);
    if (await view.edit(record, body, kind)) onDone(); else setBusy(false);
  };
  return <div role="group" aria-label="Edit memory" className="pt-1 pb-4">
    <Textarea autoFocus rows={3} aria-label="Memory text" value={body} disabled={busy} onChange={event => setBody(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !blocked) { event.preventDefault(); void save(); }
        // Leave the edit, not the screen.
        else if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); onDone(); }
      }} />
    {over && <p className="mt-2 text-meta text-destructive">{length.toLocaleString()} of {MAX_MEMORY_BODY_CHARS.toLocaleString()} characters. Shorten it; nothing is cut for you.</p>}
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <div className="w-36"><SelectField label="Type" value={kind} disabled={busy} onChange={setKind} options={KIND_OPTIONS} /></div>
      <Button variant="ghost" className="ml-auto" disabled={busy} onClick={onDone}>Cancel</Button>
      <Button variant="outline" loading={busy} disabled={blocked} onClick={() => void save()}>Save</Button>
    </div>
  </div>;
}

/** One memory. It opens in place onto its story: what the person said, and the
 *  chats that have known it since. */
export function MemoryRow({ record, meta, end }: {
  record: MemoryRecord;
  meta?: ReactNode;
  /** The row's answer: buttons that stay in view. */
  end?: ReactNode;
}) {
  const view = useMemoryView();
  const open = view.openId === record.id;
  const [editing, setEditing] = useState(false);
  useResetOnChange([open], () => { if (open) setEditing(false); });
  const { title, cut } = rowTitle(record.body);
  const { stories } = view;
  const story = stories.get(record.id);
  // Read when it opens, and again if memory changes while it is open.
  useEffect(() => { if (open) stories.read(record.id); }, [open, stories, record.id]);
  const replaces = record.status === "proposed" && record.supersedes ? view.bodyOf(record.supersedes) ?? null : undefined;
  return <Reveal open={!view.undo.hidden.has(rowKey(record))}>
    <DisclosureRow data-memory={record.id} title={title} meta={meta} end={end} open={open}
      onIntent={() => stories.read(record.id)} onToggle={() => view.setOpenId(open ? null : record.id)}>
      <Reveal open={!editing}>
        <div data-memory-detail={record.id} className="pt-1 select-text">
          {cut && <p className="pb-4 text-ui leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground/80">{record.body.trim()}</p>}
          {replaces !== undefined && <p className="pb-4 text-ui leading-relaxed text-foreground/65 wrap-anywhere">{replaces ? <>Replaces: <span className="text-foreground/80">{rowTitle(replaces).title}</span></> : "Replaces an earlier version"}</p>}
          {story === undefined ? <StorySkeleton /> : <Story record={record} story={story} />}
          <div className={ACTIONS}>
            {record.status === "active" && <Button variant="ghost" size="compact" onClick={() => setEditing(true)}>Edit</Button>}
            {record.status !== "expired" && <MoveMenu record={record} />}
            {record.status === "active" && <Button variant="destructive-ghost" size="compact" onClick={() => view.forget(record)}>Forget</Button>}
          </div>
        </div>
      </Reveal>
      <Reveal open={editing}><Editor record={record} onDone={() => setEditing(false)} /></Reveal>
    </DisclosureRow>
  </Reveal>;
}

/** The quiet line under a memory's text: what it is, and what the list it is
 *  in does not say. */
export function rowMeta(record: MemoryRecord, parts: { from?: string; uses?: number; sure?: boolean } = {}): string {
  return [
    kindLabel(record.kind),
    parts.from && `from ${parts.from}`,
    parts.sure && record.confidenceBps != null && `${Math.round(record.confidenceBps / 100)}% sure`,
    record.status === "proposed" && record.provenance === "agent_proposal" && "suggested by an agent",
    record.status === "proposed" && record.supersedes && "updates one you have",
    parts.uses && `used ${parts.uses.toLocaleString()} ${parts.uses === 1 ? "time" : "times"} in 14 days`,
    record.status === "expired" && record.validTo && `retired ${relative(record.validTo)}`,
  ].filter(Boolean).join(" · ");
}

/** The answer to one waiting memory. */
export function Answer({ record, disabled, onAnswer }: { record: MemoryRecord; disabled?: boolean; onAnswer: (keep: boolean) => void }) {
  const about = rowTitle(record.body).title;
  return <>
    <Button variant="ghost" size="compact" disabled={disabled} aria-label={`No: ${about}`} onClick={() => onAnswer(false)}>No</Button>
    <Button variant="outline" size="compact" disabled={disabled} aria-label={`Remember: ${about}`} onClick={() => onAnswer(true)}><Check aria-hidden="true" />Remember</Button>
  </>;
}
