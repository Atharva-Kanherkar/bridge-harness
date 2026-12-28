import { useState, type ReactNode } from "react";
import { Archive, ChevronRight, Ungroup } from "lucide-react";
import { cn } from "@/lib/utils";
import { useResetOnChange } from "@/useResetOnChange";
import { APP_GLYPHS } from "@/apps/registry";
import { Button } from "@/components/ui/button";
import { MoreMenu } from "@/components/ui/more-menu";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";
import { FOLDED_AT_FIRST, questionText, type BoardItem, type BoardLine, type BoardSection, type BoardTrail } from "@/trailBoard";
import type { Session } from "@/types";
import { GroupLabel } from "../SidebarGroupLabel";
import { GROUP_ROW_CAP } from "../sidebarChats";

const DOT: Record<BoardLine["tone"], string | null> = {
  needsYou: "bg-warning",
  danger: "bg-destructive",
  ready: "bg-success",
  live: "bg-info",
  plain: null,
};

export type TrailBoardActions = {
  openTrail: (trailId: string) => void;
  answer: (sessionId: string, accept: boolean) => void;
  archive: (trailId: string) => void;
  ungroup: (trailId: string) => void;
};

function toggled(keys: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(keys);
  if (!next.delete(key)) next.add(key);
  return next;
}

/** One piece of work: its name, the line that says how it stands, and its
 *  chats when unfolded. The name opens the trail's page. */
function TrailRow({ item, open, onToggle, actions, renderChat }: {
  item: BoardTrail;
  open: boolean;
  onToggle: () => void;
  actions: TrailBoardActions;
  renderChat: (chat: Session, index: number, count: number) => ReactNode;
}) {
  const { trail, chats, line, unread } = item;
  const dot = DOT[line.tone];
  return (
    <div className="flex flex-col gap-0.5" data-trail-row={trail.id}>
      <div className="group/row flex items-center rounded-md transition-colors hover:bg-accent">
        <Button
          variant="ghost"
          size="icon-compact"
          className={cn("ml-0.5 shrink-0", chats.length === 0 && "invisible")}
          onClick={onToggle}
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} the chats of ${trail.title}`}
        >
          <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" className={cn("transition-transform", open && "rotate-90")} />
        </Button>
        <Tip label={trail.title} side="right"><RowButton size="bare" tone="plain" className="h-11 flex-1" onClick={() => actions.openTrail(trail.id)}>
          <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 pl-1">
            {unread && <span className="sr-only">Unread: </span>}
            <span className="flex min-w-0 items-center gap-1.5">
              {unread && <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden="true" />}
              <span className={cn("min-w-0 flex-1 truncate text-ui leading-4 text-foreground", unread && "font-medium")}>{trail.title}</span>
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-caption leading-3.5 text-muted-foreground" data-trail-line={line.tone}>
              {dot && <span className={cn("size-1.5 shrink-0 rounded-full", dot)} aria-hidden="true" />}
              <span className="min-w-0 truncate">{line.text}</span>
            </span>
          </span>
        </RowButton></Tip>
        <span className="mr-1 flex shrink-0 opacity-0 transition-opacity has-focus-visible:opacity-100 has-aria-expanded:opacity-100 group-hover/row:opacity-100">
          <MoreMenu
            label={`More for ${trail.title}`}
            size="icon-compact"
            actions={[
              { label: "Open trail", icon: APP_GLYPHS.trails, onSelect: () => actions.openTrail(trail.id) },
              !trail.archivedAt && { label: "Archive trail", icon: Archive, onSelect: () => actions.archive(trail.id) },
              { label: "Ungroup chats", icon: Ungroup, onSelect: () => actions.ungroup(trail.id) },
            ]}
          />
        </span>
        <span className="mr-2 shrink-0 text-caption tabular-nums text-muted-foreground/60" aria-hidden="true">{chats.length || ""}</span>
      </div>
      {open && chats.length > 0 && <div className="flex flex-col gap-0.5 pl-3">{chats.map((chat, index) => renderChat(chat, index, chats.length))}</div>}
    </div>
  );
}

/** A likely match, asked in one line under the chat. */
export function TrailQuestion({ text, onAnswer }: { text: string; onAnswer: (accept: boolean) => void }) {
  return (
    <div className="flex flex-col gap-1 pb-1.5 pl-2 pr-1 text-caption text-muted-foreground" role="group" aria-label={text} data-trail-question="">
      <span className="line-clamp-2 leading-snug">{text}</span>
      <span className="flex items-center gap-1">
        <Button variant="secondary" size="compact" onClick={() => onAnswer(true)}>Yes</Button>
        <Button variant="ghost" size="compact" onClick={() => onAnswer(false)}>No</Button>
      </span>
    </div>
  );
}

/** The chat list as pieces of work, what needs the person first. */
export function SidebarTrailBoard({ sections, filtering, activeSessionId, chatTitle, actions, renderChat }: {
  sections: readonly BoardSection[];
  /** The list is searched or filtered: everything found starts open. */
  filtering: boolean;
  activeSessionId?: string;
  chatTitle: (id: string) => string | undefined;
  actions: TrailBoardActions;
  renderChat: (chat: Session, section: string, index: number, count: number, indented: boolean) => ReactNode;
}) {
  // What the person folded or unfolded, over how each one starts.
  const [listFolds, setListFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  // A search has folds of its own, forgotten when it ends.
  const [searchFolds, setSearchFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  useResetOnChange([filtering], () => setSearchFolds(new Map()));
  const folds = filtering ? searchFolds : listFolds;
  const [inFull, setInFull] = useState<ReadonlySet<string>>(new Set());
  const setOpen = (key: string, open: boolean) => (filtering ? setSearchFolds : setListFolds)(current => new Map(current).set(key, open));
  // Going to a chat unfolds its trail and the section that is in, which then
  // stay as the person leaves them, also when the trail moves to another one.
  const holds = (item: BoardItem) => item.kind === "chat" ? item.chat.id === activeSessionId : item.chats.some(chat => chat.id === activeSessionId);
  const home = sections.find(section => section.items.some(holds));
  const activeItem = home?.items.find(holds)?.key;
  const [shownFor, setShownFor] = useState<{ chat?: string; item?: string }>({});
  if (activeSessionId !== shownFor.chat || (activeItem && activeItem !== shownFor.item)) {
    setShownFor({ chat: activeSessionId, item: activeItem });
    if (home && activeItem) {
      setListFolds(current => new Map(current).set(home.key, true).set(activeItem, true));
      if (home.items.findIndex(holds) >= GROUP_ROW_CAP) setInFull(current => new Set(current).add(home.key));
    }
  }
  return <>
    {sections.map(section => {
      const holdsActive = section.items.some(holds);
      const folded = !(folds.get(section.key) ?? (filtering || !FOLDED_AT_FIRST.has(section.key)));
      const overCap = section.items.length > GROUP_ROW_CAP;
      const capped = overCap && !inFull.has(section.key);
      const items = folded ? [] : capped ? section.items.slice(0, GROUP_ROW_CAP) : section.items;
      return (
        <section key={section.key} aria-label={section.label} data-trail-section={section.key} className="mb-2 flex flex-col gap-0.5">
          <GroupLabel label={section.label} count={section.items.length} folded={folded} active={folded && holdsActive} onToggle={() => setOpen(section.key, folded)} />
          {items.map((item, index) => {
            if (item.kind === "chat") {
              return (
                <div key={item.key} className="flex flex-col">
                  {renderChat(item.chat, section.key, index, items.length, false)}
                  {item.question && <TrailQuestion text={questionText(item.question, chatTitle)} onAnswer={accept => actions.answer(item.chat.id, accept)} />}
                </div>
              );
            }
            const open = folds.get(item.key) ?? (filtering || item.asks);
            return <TrailRow
              key={item.key}
              item={item}
              open={open}
              onToggle={() => setOpen(item.key, !open)}
              actions={actions}
              renderChat={(chat, at, count) => renderChat(chat, item.key, at, count, true)}
            />;
          })}
          {overCap && !folded && (
            <RowButton size="sm" tone="muted" aria-expanded={!capped} onClick={() => setInFull(current => toggled(current, section.key))}>
              <span className="pl-0.5">{capped ? `Show ${section.items.length - GROUP_ROW_CAP} more` : "Show less"}</span>
            </RowButton>
          )}
        </section>
      );
    })}
  </>;
}
