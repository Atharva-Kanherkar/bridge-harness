// The settings rail: back to the app, search, every page as a destination,
// then Updates and the reset action in the footer.
//
// Settings takes the window's sidebar slot rather than sitting beside it, the
// way System Settings and most desktop apps do it: two stacked navigation
// columns made every page narrow and asked the eye to pick which sidebar was
// in charge. The rail's title strip reserves room for the traffic lights and
// drags the window. Navigation starts below it.
//
// Every page is one click away at every width. On a wide window the rail is a
// full-height column with its own scroll; below md it collapses to a section
// picker that lists the same pages under the same group labels. Advanced is
// collapsed by default and remembers being opened. Reset lives here, behind a
// confirmation that names what it deletes, because a destructive global
// action does not belong in a page header.

import { useEffect, useState } from "react";
import {
  RotateCcw as ArrowCounterClockwise, ChevronLeft as CaretLeft, ChevronRight as CaretRight, Code, Download as DownloadSimple, RefreshCw, type LucideIcon as Icon, Keyboard, Search as MagnifyingGlass, Bot as Robot,
  ScrollText as Scroll, ShieldCheck, SlidersHorizontal, Sparkles as Sparkle, Sun, HardDrive, Archive, Mic, Bell, KeyRound, MessagesSquare, Newspaper, Cpu, CircleUser, Smartphone,
  TextCursorInput, ArrowDown, ArrowUp, CornerDownLeft,
} from "lucide-react";
import { ALL_PAGES, PAGES, RAIL_GROUPS, type PageId } from "./sections";
import { rankSettingsRows, searchDestination, type RankedSettings, type SearchableRow } from "./settingsSearch";
import { GhostButton, Select, TextButton } from "./kit";
import type { UpdateInfo } from "../../updater";
import { cn } from "@/lib/utils";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Kbd } from "@/components/ui/kbd";
import { MarkedText } from "../MarkedText";
import { useResetOnChange } from "../../useResetOnChange";

const RESULTS_ID = "settings-search-results";
const resultId = (index: number) => `settings-search-result-${index}`;

const PAGE_ICONS: Record<PageId, Icon> = {
  account: CircleUser,
  general: Sun,
  notifications: Bell,
  voice: Mic,
  composer: Keyboard,
  everywhere: TextCursorInput,
  menuBar: SlidersHorizontal,
  iphone: Smartphone,
  chatDefaults: MessagesSquare,
  codingAgents: Code,
  models: Cpu,
  agents: Robot,
  permissions: ShieldCheck,
  keys: KeyRound,
  import: DownloadSimple,
  archives: Archive,
  data: HardDrive,
  workers: Sparkle,
  prompts: Scroll,
  work: Newspaper,
  updates: RefreshCw,
};

export const ADVANCED_OPEN_KEY = "bridge.settings.railAdvancedOpen";

function readAdvancedOpen(): boolean {
  try { return localStorage.getItem(ADVANCED_OPEN_KEY) === "true"; } catch { return false; }
}

function writeAdvancedOpen(open: boolean) {
  try { localStorage.setItem(ADVANCED_OPEN_KEY, open ? "true" : "false"); } catch { /* the fold still works for this visit */ }
}

/** The narrow-window picker: every page, under the rail's group labels. */
const PICKER_OPTIONS = ALL_PAGES.map(id => ({
  value: id,
  label: PAGES[id].label,
  group: RAIL_GROUPS.find(group => group.pages.includes(id))?.label ?? "Bridge",
}));

export function SettingsRail({ section, query, rows, onQueryChange, onSelect, onSearchSelect, onResetAll, onExit, resetting, availableUpdate }: {
  section: PageId;
  query: string;
  rows: SearchableRow[];
  onQueryChange: (next: string) => void;
  onSelect: (next: PageId) => void;
  onSearchSelect: (row: SearchableRow) => void;
  onResetAll: () => void;
  /** Leave Settings for wherever the user was before it. */
  onExit?: () => void;
  resetting: boolean;
  availableUpdate?: UpdateInfo;
}) {
  const [confirming, setConfirming] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(readAdvancedOpen);
  const results = query.trim() ? rankSettingsRows(query, rows) : null;
  // Arrows in the field choose a hit and Enter reveals it; a new query
  // starts on its best match. Tab and click still work on every row.
  const ordered = results ? [...results.named, ...results.mentioned] : [];
  const [selected, setSelected] = useState(0);
  useResetOnChange([query], () => setSelected(0));
  const active = ordered.length ? Math.min(selected, ordered.length - 1) : -1;
  useEffect(() => {
    if (active >= 0) document.getElementById(resultId(active))?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const item = (id: PageId) => {
    const PageIcon = PAGE_ICONS[id];
    const active = section === id;
    return <RowButton
      key={id}
      tone="nav"
      shape="card"
      active={active}
      aria-current={active ? "page" : undefined}
      onClick={() => onSelect(id)}
    >
      <PageIcon size={14} strokeWidth={1.7} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{PAGES[id].label}</span>
      {id === "updates" && availableUpdate && <span role="img" aria-label="Update available" className="size-1.5 shrink-0 rounded-full bg-foreground" />}
    </RowButton>;
  };

  return <nav aria-label="Settings" className="u-vibrancy-sidebar flex w-full shrink-0 flex-col border-b border-sidebar-border bg-sidebar md:h-full md:w-60 md:border-b-0 md:border-r">
    <div data-tauri-drag-region="deep" aria-hidden="true" className="hidden h-11 shrink-0 md:block" />
    <div data-tauri-drag-region="deep" className="flex h-11 shrink-0 items-center justify-between gap-2 u-traffic-inset pl-24 pr-3 md:h-auto md:px-3 md:pb-2 md:pl-3">
      {onExit ? <Button variant="quiet" size="xs" className="self-center md:self-start" onClick={onExit}>
        <CaretLeft size={14} strokeWidth={1.7} aria-hidden="true" />Back to app
      </Button> : <span />}
      {!confirming && <Button
        variant="quiet"
        size="icon-xs"
        className="md:hidden"
        disabled={resetting}
        aria-label="Reset settings"
        tooltip="Reset agents, models and instructions"
        onClick={() => setConfirming(true)}
      >
        <ArrowCounterClockwise size={13} strokeWidth={1.7} aria-hidden="true" />
      </Button>}
    </div>
    <div className="flex shrink-0 items-center gap-2 px-3 pb-2.5 md:block md:pb-2">
      <div className="min-w-0 flex-1 md:hidden">
        <Select label="Settings section" value={section} options={PICKER_OPTIONS} onChange={value => onSelect(value as PageId)} width="w-full" />
      </div>
      <InputGroup className="min-w-0 flex-1">
        <InputGroupAddon><MagnifyingGlass size={12} strokeWidth={1.7} aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput
          size="sm"
          type="search"
          value={query}
          aria-label="Search settings"
          placeholder="Search settings"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={ordered.length > 0}
          aria-controls={ordered.length ? RESULTS_ID : undefined}
          aria-activedescendant={active >= 0 ? resultId(active) : undefined}
          onChange={event => onQueryChange(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || !ordered.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setSelected(Math.min(ordered.length - 1, Math.max(0, active + (event.key === "ArrowDown" ? 1 : -1))));
            }
            if (event.key === "Enter") {
              event.preventDefault();
              onSearchSelect(ordered[active]);
            }
          }}
        />
      </InputGroup>
    </div>

    <div className={cn("min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-1", results ? "max-h-72 md:max-h-none" : "hidden md:block")}>
      {results
        ? <SearchResults query={query} results={results} active={active} onSelect={onSearchSelect} />
        : RAIL_GROUPS.map(group => {
            const collapsible = group.id === "advanced";
            // The page on screen is always visible, even inside a closed fold.
            const open = !collapsible || advancedOpen || group.pages.includes(section);
            return <div key={group.id} role="group" aria-label={group.label} className="mt-4 first:mt-1">
              {collapsible
                ? <RowButton
                    size="sm"
                    tone="plain"
                    aria-expanded={open}
                    onClick={() => { const next = !open; setAdvancedOpen(next); writeAdvancedOpen(next); }}
                  >
                    <span className="flex-1">{group.label}</span>
                    <CaretRight size={12} strokeWidth={1.7} aria-hidden="true" className={cn("transition-transform", open && "rotate-90")} />
                  </RowButton>
                : <p className="flex h-6 items-center px-2 text-caption font-medium text-muted-foreground">{group.label}</p>}
              {open && <div className="mt-0.5 space-y-px">{group.pages.map(item)}</div>}
            </div>;
          })}
    </div>

    <div className={cn("shrink-0 space-y-1 border-t border-border/60 p-3", !confirming && "hidden md:block")}>
      <div className="hidden md:block">{item("updates")}</div>
      {confirming
        ? <div className="rounded-lg border border-border-card bg-card p-2.5">
            <p className="text-caption leading-relaxed text-muted-foreground">
              This restores default agent settings, model choices, and instructions, and removes your agents. Chats and sign-in details are kept.
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <GhostButton onClick={() => setConfirming(false)}>Keep them</GhostButton>
              <TextButton tone="destructive" disabled={resetting} onClick={() => { setConfirming(false); onResetAll(); }}>Reset everything</TextButton>
            </div>
          </div>
        : <RowButton
            tone="muted"
            shape="card"
            className="items-start"
            disabled={resetting}
            onClick={() => setConfirming(true)}
          >
            <ArrowCounterClockwise size={14} strokeWidth={1.7} aria-hidden="true" className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1">Reset agents, models and instructions</span>
          </RowButton>}
    </div>
  </nav>;
}

function SearchResults({ query, results, active, onSelect }: {
  query: string;
  results: RankedSettings;
  active: number;
  onSelect: (row: SearchableRow) => void;
}) {
  const { named, mentioned } = results;
  if (named.length + mentioned.length === 0) {
    return <p className="px-2 py-2 text-caption text-muted-foreground">No setting matches that.</p>;
  }
  const terms = [query.trim()];
  const key = (row: SearchableRow) => `${row.page}:${row.id ?? row.target?.id ?? "page"}:${row.label}`;
  return <>
    <div aria-hidden="true" className="flex items-center justify-between gap-2 px-2 pb-2 text-caption text-muted-foreground">
      <span className="flex items-center gap-1"><Kbd look="app"><ArrowUp /></Kbd><Kbd look="app"><ArrowDown /></Kbd><span className="pl-0.5">Select</span></span>
      <span className="flex items-center gap-1"><Kbd look="app"><CornerDownLeft /></Kbd><span className="pl-0.5">Reveal</span></span>
    </div>
    <div id={RESULTS_ID} role="listbox" aria-label="Search results">
      {named.map((row, index) => <RowButton
        key={key(row)}
        id={resultId(index)}
        role="option"
        aria-selected={index === active}
        tone="default"
        shape="card"
        onClick={() => onSelect(row)}
      ><span className="block min-w-0 flex-1">
        <span className="block truncate text-ui"><MarkedText text={row.label} terms={terms} /></span>
        <span className="block truncate text-caption text-muted-foreground">{searchDestination(row)}</span>
      </span></RowButton>)}
      {mentioned.length > 0 && <div role="group" aria-label="Also mentioned in" className={cn(named.length > 0 && "mt-2 border-t border-border pt-2")}>
        <p aria-hidden="true" className="px-2 pb-1 text-caption font-medium text-muted-foreground">Also mentioned in</p>
        {mentioned.map((row, offset) => {
          const index = named.length + offset;
          return <RowButton
            key={key(row)}
            id={resultId(index)}
            role="option"
            aria-selected={index === active}
            aria-description={searchDestination(row)}
            tone="muted"
            shape="card"
            onClick={() => onSelect(row)}
          ><span className="block min-w-0 flex-1 truncate text-ui">{row.label}</span></RowButton>;
        })}
      </div>}
    </div>
  </>;
}
