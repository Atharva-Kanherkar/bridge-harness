// The settings rail: back to the app, search, the everyday pages, then three
// groups that open in place, then Updates.
//
// Settings takes the window's sidebar slot rather than sitting beside it, the
// way System Settings and most desktop apps do it: two stacked navigation
// columns made every page narrow and asked the eye to pick which sidebar was
// in charge. The rail's title strip reserves room for the traffic lights and
// drags the window; Back sits at its far end.
//
// Agents & models, Data and Advanced are closed until wanted, so the whole rail
// fits a short window. The group holding the page on screen opens by itself,
// and each group remembers being opened. Below md the rail collapses to a
// section picker that lists the same pages under the same group labels.

import { useEffect, useState } from "react";
import {
  Archive, ArrowDown, ArrowLeft, ArrowUp, Bell, Box, ChevronRight, CircleUser, Cloud, Code, CornerDownLeft, Cpu, Database, Download, Globe, HardDrive, KeyRound, Keyboard, MessagesSquare, Mic,
  Palette, PanelTopDashed, RefreshCw, ScrollText, Search, Server, Settings2, ShieldCheck, SlidersHorizontal, Slack, Smartphone, Sparkles, TextCursorInput, type LucideIcon,
} from "lucide-react";
import { APP_GLYPHS } from "../../apps/registry";
import { ALL_PAGES, PAGES, RAIL_GROUPS, type PageId, type RailGroupId } from "./sections";
import { rankSettingsRows, searchDestination, type RankedSettings, type SearchableRow } from "./settingsSearch";
import { Select } from "./kit";
import type { UpdateInfo } from "../../updater";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { useResetOnChange } from "../../useResetOnChange";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Kbd } from "@/components/ui/kbd";
import { MarkedText } from "../MarkedText";

const RESULTS_ID = "settings-search-results";
const resultId = (index: number) => `settings-search-result-${index}`;

const PAGE_ICONS: Record<PageId, LucideIcon> = {
  account: CircleUser,
  general: SlidersHorizontal,
  themes: Palette,
  notifications: Bell,
  voice: Mic,
  composer: TextCursorInput,
  shortcuts: Keyboard,
  everywhere: Globe,
  menuBar: PanelTopDashed,
  iphone: Smartphone,
  slack: Slack,
  chatDefaults: MessagesSquare,
  codingAgents: Code,
  models: Box,
  agents: APP_GLYPHS.agents,
  permissions: ShieldCheck,
  keys: KeyRound,
  machines: Server,
  cloud: Cloud,
  import: Download,
  archives: Archive,
  data: HardDrive,
  workers: Sparkles,
  prompts: ScrollText,
  updates: RefreshCw,
};

/** The groups that open in place. Basics is always in view. */
const FOLDS: Record<Exclude<RailGroupId, "basics">, { icon: LucideIcon; key: string }> = {
  agents: { icon: Cpu, key: "bridge.settings.railAgentsOpen" },
  data: { icon: Database, key: "bridge.settings.railDataOpen" },
  advanced: { icon: Settings2, key: "bridge.settings.railAdvancedOpen" },
};
export const ADVANCED_OPEN_KEY = FOLDS.advanced.key;

function readOpen(group: RailGroupId): boolean {
  if (group === "basics") return true;
  try { return localStorage.getItem(FOLDS[group].key) === "true"; } catch { return false; }
}

function writeOpen(group: RailGroupId, open: boolean) {
  if (group === "basics") return;
  try { localStorage.setItem(FOLDS[group].key, open ? "true" : "false"); } catch { /* the fold still works for this visit */ }
}

const groupOf = (page: PageId) => RAIL_GROUPS.find(group => group.pages.includes(page))?.id;

/** The narrow-window picker: every page, under the rail's group labels. */
const PICKER_OPTIONS = ALL_PAGES.map(id => ({
  value: id,
  label: PAGES[id].label,
  group: RAIL_GROUPS.find(group => group.pages.includes(id))?.label ?? "Bridge",
}));

export function SettingsRail({ section, query, rows, onQueryChange, onSelect, onSearchSelect, onExit, availableUpdate }: {
  section: PageId;
  query: string;
  rows: SearchableRow[];
  onQueryChange: (next: string) => void;
  onSelect: (next: PageId) => void;
  onSearchSelect: (row: SearchableRow) => void;
  /** Leave Settings for wherever the user was before it. */
  onExit?: () => void;
  availableUpdate?: UpdateInfo;
}) {
  const [open, setOpen] = useState<Record<RailGroupId, boolean>>(() => {
    const here = groupOf(section);
    return Object.fromEntries(RAIL_GROUPS.map(group => [group.id, group.id === here || readOpen(group.id)])) as Record<RailGroupId, boolean>;
  });
  // A page reached from search or a link brings its group into view. Closing it
  // again afterwards is the person's choice, and sticks.
  useResetOnChange([section], () => {
    const here = groupOf(section);
    if (here) setOpen(current => current[here] ? current : { ...current, [here]: true });
  });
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
    return <RowButton key={id} size="rail" tone="rail" shape="app" active={active} aria-current={active ? "page" : undefined} onClick={() => onSelect(id)}>
      <PageIcon aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{PAGES[id].label}</span>
      {id === "updates" && availableUpdate && <span role="img" aria-label="Update available" className="size-1.5 shrink-0 rounded-full bg-foreground" />}
    </RowButton>;
  };

  return <nav aria-label="Settings" className="u-vibrancy-sidebar flex w-full shrink-0 flex-col border-b border-foreground/10 bg-sidebar md:h-full md:w-[230px] md:border-r md:border-b-0">
    {/* The inset plus the button's margin lands on the search field's edge when
        the traffic lights are away, and just past them when they are not. */}
    <div data-tauri-drag-region="deep" className="flex h-14 shrink-0 items-center u-traffic-inset pl-22 pr-2 traffic:h-13">
      {onExit && <Button variant="ghost" className="ml-2" onClick={onExit}><ArrowLeft aria-hidden="true" />Back to app</Button>}
    </div>
    <div className="flex shrink-0 items-center gap-2 px-4 pb-3">
      <div className="min-w-0 flex-1 md:hidden">
        <Select label="Settings section" value={section} options={PICKER_OPTIONS} onChange={value => onSelect(value as PageId)} width="w-full" />
      </div>
      <div role="search" className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-control bg-foreground/6 px-3 text-ui">
        <Search size={15} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/68" />
        <Input unstyled size="bare" look="app-field" type="search" className="min-w-0 flex-1" value={query} aria-label="Search settings" placeholder="Search settings"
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
      </div>
    </div>

    <div className={cn("min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-1", results ? "max-h-72 md:max-h-none" : "hidden md:block")}>
      {results
        ? <SearchResults query={query} results={results} active={active} onSelect={onSearchSelect} />
        : <>
          {RAIL_GROUPS.map(group => {
            if (group.id === "basics") return <div key={group.id} role="group" aria-label={group.label} className="mb-6 space-y-1">{group.pages.map(item)}</div>;
            const GroupIcon = FOLDS[group.id].icon;
            const shown = open[group.id];
            return <div key={group.id} role="group" aria-label={group.label} className="mb-1">
              {/* Closed over the page on screen, the group stands in for it. */}
              <RowButton size="rail" tone="rail" shape="app" active={!shown && group.pages.includes(section)} aria-expanded={shown}
                onClick={() => { setOpen(current => ({ ...current, [group.id]: !shown })); writeOpen(group.id, !shown); }}>
                <GroupIcon aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{group.label}</span>
                <ChevronRight aria-hidden="true" className={cn("text-foreground/50 transition-transform", shown && "rotate-90")} />
              </RowButton>
              {shown && <div className="my-1 ml-5 space-y-1 border-l border-foreground/10 pl-2">{group.pages.map(item)}</div>}
            </div>;
          })}
          <div className="mt-6">{item("updates")}</div>
        </>}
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
    return <p className="px-3 py-2 text-ui text-foreground/70">No setting matches that.</p>;
  }
  const terms = [query.trim()];
  const key = (row: SearchableRow) => `${row.page}:${row.id ?? row.target?.id ?? "page"}:${row.label}`;
  return <>
    <div aria-hidden="true" className="flex items-center justify-between gap-2 px-3 pb-2 text-meta text-foreground/60">
      <span className="flex items-center gap-1"><Kbd><ArrowUp /></Kbd><Kbd><ArrowDown /></Kbd><span className="pl-0.5">Select</span></span>
      <span className="flex items-center gap-1"><Kbd><CornerDownLeft /></Kbd><span className="pl-0.5">Reveal</span></span>
    </div>
    <div id={RESULTS_ID} role="listbox" aria-label="Search results">
      {named.map((row, index) => <RowButton
        key={key(row)}
        id={resultId(index)}
        role="option"
        aria-selected={index === active}
        size="rail-lines"
        tone="rail"
        shape="app"
        onClick={() => onSelect(row)}
      ><span className="block min-w-0 flex-1">
        <span className="block truncate text-ui"><MarkedText text={row.label} terms={terms} /></span>
        <span className="block truncate text-meta text-foreground/60">{searchDestination(row)}</span>
      </span></RowButton>)}
      {mentioned.length > 0 && <div role="group" aria-label="Also mentioned in" className={cn(named.length > 0 && "mt-2 border-t border-foreground/8 pt-2")}>
        <p aria-hidden="true" className="px-3 pb-1 text-meta font-medium text-foreground/60">Also mentioned in</p>
        {mentioned.map((row, offset) => {
          const index = named.length + offset;
          return <RowButton
            key={key(row)}
            id={resultId(index)}
            role="option"
            aria-selected={index === active}
            aria-description={searchDestination(row)}
            size="rail"
            tone="rail"
            shape="app"
            onClick={() => onSelect(row)}
          ><span className="block min-w-0 flex-1 truncate text-ui">{row.label}</span></RowButton>;
        })}
      </div>}
    </div>
  </>;
}
