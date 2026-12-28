// The Settings design system, in one file.
//
// The rule every page here obeys: **a page is a column of groups, a group is a
// list of rows on hairlines, a row is one label and one control.** Nothing else
// appears on a settings page. Before this kit existed, eight sections had four content
// widths, ten type sizes, five card styles, and five different save patterns,
// because each one drew its own layout. A page that can only compose these
// primitives cannot drift that way again.
//
// Desktop controls and group rhythm are shared with the main destinations.
// Settings remain rows of labels and controls with quiet explanatory text.
//
// Shared controls use the same Lucide symbols as the rest of Bridge.

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown as CaretDown, ChevronRight as CaretRight, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { AppTabs } from "@/components/ui/app-tabs";
import { Button } from "@/components/ui/button";
import { MoreMenu, type MoreAction } from "@/components/ui/more-menu";
import { Input } from "@/components/ui/input";
import { RowButton } from "@/components/ui/row";
import { Select as SelectRoot, SelectGroup, SelectGroupLabel, SelectItem, SelectPopup, SelectTrigger } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Switch as SwitchControl } from "@/components/ui/switch";
import { SETTINGS_COLUMN } from "./layout";
import { PAGES, type PageId } from "./sections";
import { useResetOnChange } from "../../useResetOnChange";

export { Segmented } from "@/components/ui/segmented";

/* ── page ─────────────────────────────────────────────────────────────────── */

export type Crumb = { label: string; onClick?: () => void };

export { SETTINGS_COLUMN, SETTINGS_COLUMN_WIDE } from "./layout";

/** What every page's More menu offers (Reset). The screen owns it, so a page
 *  never has to pass it along. */
export const SettingsMenuContext = createContext<readonly MoreAction[]>([]);

/**
 * One settings page, the same anatomy everywhere: an optional breadcrumb, a
 * title, one line of description, an optional action, then labeled groups of
 * rows and at most one `SettingsFold`.
 */
export function SettingsPage({ title, description, breadcrumb, action, children }: {
  title: string;
  description?: string;
  breadcrumb?: Crumb[];
  action?: ReactNode;
  children: ReactNode;
}) {
  const menu = useContext(SettingsMenuContext);
  return <div data-settings-column className={cn("@container/settings", SETTINGS_COLUMN)}>
    {breadcrumb && breadcrumb.length > 0 && <nav aria-label="Breadcrumb" className="mb-3 flex items-center gap-2 text-ui text-foreground/68">
      {breadcrumb.map((crumb, index) => <span key={`${crumb.label}-${index}`} className="flex items-center gap-2">
        {index > 0 && <CaretRight size={14} strokeWidth={1.6} aria-hidden="true" className="text-foreground/50" />}
        {crumb.onClick
          ? <Button variant="link" size="inline" onClick={crumb.onClick}>{crumb.label}</Button>
          : <span>{crumb.label}</span>}
      </span>)}
    </nav>}
    <header className="mb-7 flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="min-w-0 grow basis-48">
        <h2 className="font-display text-title font-semibold leading-tight tracking-tight break-words text-foreground">{title}</h2>
        {description && <p className="mt-1.5 text-ui leading-relaxed text-foreground/70">{description}</p>}
      </div>
      {(action || menu.length > 0) && <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">{action}<MoreMenu label="More settings actions" width={288} actions={menu} /></div>}
    </header>
    <div className="space-y-9">{children}</div>
  </div>;
}

/** Opens another settings page from inside one. */
export const SettingsNavContext = createContext<((page: PageId) => void) | null>(null);

/** Direct links to the pages a person often needs next. */
export function SettingsLinks({ pages }: { pages: readonly PageId[] }) {
  const open = useContext(SettingsNavContext);
  if (!open) return null;
  return <nav aria-label="Related settings" className="-ml-3 flex flex-wrap items-center gap-1.5">
    {pages.map(page => <Button key={page} variant="ghost" onClick={() => open(page)}>{PAGES[page].label}<CaretRight aria-hidden="true" /></Button>)}
  </nav>;
}

/* ── tabs ─────────────────────────────────────────────────────────────────── */

export type SettingsTab<T extends string> = { value: T; label: string; content: ReactNode };

/** A page long enough to split. Every tab stays mounted, so a draft in one
 *  survives a look at another, and a search hit can open the tab it is in. */
export function SettingsTabs<T extends string>({ label, tabs, children }: {
  label: string;
  tabs: readonly SettingsTab<T>[];
  /** Shown between the tabs and whichever one is open. */
  children?: (value: T) => ReactNode;
}) {
  const [value, setValue] = useState<T>(tabs[0].value);
  return <div>
    <AppTabs label={label} tabs={tabs} value={value} onChange={setValue} className="mb-7" />
    {children?.(value)}
    {tabs.map(tab => <SettingsTabPanel key={tab.value} label={tab.label} open={tab.value === value} onReveal={() => setValue(tab.value)}>{tab.content}</SettingsTabPanel>)}
  </div>;
}

/** Fired at a closed tab that holds the row a search hit asked for. */
export const REVEAL_EVENT = "settings-reveal";

function SettingsTabPanel({ label, open, onReveal, children }: { label: string; open: boolean; onReveal: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const reveal = useRef(onReveal);
  useEffect(() => { reveal.current = onReveal; });
  useEffect(() => {
    const node = panel.current;
    const show = () => reveal.current();
    node?.addEventListener(REVEAL_EVENT, show);
    return () => node?.removeEventListener(REVEAL_EVENT, show);
  }, []);
  return <div ref={panel} role="tabpanel" aria-label={label} hidden={!open} className="space-y-9">{children}</div>;
}

/* ── fold ─────────────────────────────────────────────────────────────────── */

/** The page's one "Advanced" fold, closed until opened. Search opens it when
 *  a hit lives inside. */
export function SettingsFold({ label = "Advanced", children }: { label?: string; children: ReactNode }) {
  return <details data-settings-fold className="group/fold">
    <summary className="flex h-control w-fit cursor-default list-none items-center gap-2 rounded-control text-ui font-medium text-foreground/70 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
      {label}<CaretRight size={15} strokeWidth={1.6} aria-hidden="true" className="text-foreground/50 transition-transform group-open/fold:rotate-90" />
    </summary>
    <div className="mt-5 space-y-9">{children}</div>
  </details>;
}

/* ── group ────────────────────────────────────────────────────────────────── */

/** A labelled list of rows, separated by hairlines. No card: the page's column
 *  is the only box a setting needs. */
export function SettingsGroup({ label, note, children, className, anchor }: {
  label?: string;
  note?: ReactNode;
  children: ReactNode;
  className?: string;
  /** The search index id for this group (see settingsSearch.ts). */
  anchor?: string;
}) {
  return <section data-settings-row={anchor} className={cn(GROUP_HIGHLIGHT, className)}>
    {(label || note) && <div className="mb-1 flex flex-wrap items-baseline gap-x-4 gap-y-1">
      {label && <h3 className="text-meta font-medium text-foreground/65">{label}</h3>}
      {note && <span className="ml-auto text-meta text-foreground/65">{note}</span>}
    </div>}
    <div className="divide-y divide-foreground/8">{children}</div>
  </section>;
}

/* ── search reveal ────────────────────────────────────────────────────────── */

/** What a search hit looks like for a moment after the screen scrolls to it. */
// The shadow carries the fill past the row's edges, which sit flush with the column.
const ROW_HIGHLIGHT = "transition-[background-color,box-shadow] duration-300 data-search-highlight:bg-accent data-search-highlight:shadow-row-fill";
const GROUP_HIGHLIGHT = "scroll-mt-6 rounded-control outline-offset-8 transition-[outline-color] duration-300 data-search-highlight:outline-2 data-search-highlight:outline-foreground/25";

/* ── row ──────────────────────────────────────────────────────────────────── */

/** The column a harness mark or an icon sits in, so titles line up. */
export function RowLead({ children }: { children: ReactNode }) {
  return <span className="grid w-5 shrink-0 place-items-center text-foreground/68">{children}</span>;
}

/**
 * One label, one control.
 *
 * `onOpen` turns the whole row into the button that opens a detail page, and
 * the row ends in a chevron instead of a control. `saved` renders the brief
 * confirmation *beside* the control: a switch that vanishes for a second and a
 * half the moment it is clicked is a switch the user cannot correct.
 */
export function SettingsRow({ label, openLabel, description, mono, lead, control, adornment, onOpen, expanded, saved, disabled, indent = false, className, anchor }: {
  label: ReactNode;
  /** The accessible name of the open action, when `label` is not plain text. */
  openLabel?: string;
  description?: ReactNode;
  /** Render the description as mono meta (an id, a path, a version line). */
  mono?: boolean;
  lead?: ReactNode;
  control?: ReactNode;
  /** Non-interactive content inside a row that opens when clicked. */
  adornment?: ReactNode;
  onOpen?: () => void;
  expanded?: boolean;
  saved?: boolean;
  disabled?: boolean;
  /** The row belongs to the switch above it. */
  indent?: boolean;
  className?: string;
  /** The search index id for this row (see settingsSearch.ts). */
  anchor?: string;
}) {
  const text = <span className="min-w-0 flex-1 basis-40 text-left">
    <span className="block text-ui font-medium text-foreground">{label}</span>
    {description !== undefined && description !== null && description !== "" && <span className={cn(
      "mt-1 block text-foreground/65",
      // Prose wraps; an id or a path truncates, because half a sentence is
      // useless and half a hash is still a hash you can widen the window to read.
      mono ? "truncate font-mono text-caption" : "text-meta leading-relaxed",
    )}>{description}</span>}
  </span>;
  const trailing = <>
    {saved && <SavedFlash />}
    {adornment}
    {control}
    {onOpen && (expanded
      ? <CaretDown size={15} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/50" />
      : <CaretRight size={15} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/50" />)}
  </>;

  // A row that only opens a page is the button, so the hit target matches what
  // the chevron promises.
  if (onOpen && !control) {
    return <RowButton
      size="bare"
      shape="app"
      data-settings-row={anchor}
      disabled={disabled}
      aria-label={openLabel}
      aria-expanded={expanded}
      onClick={onOpen}
      className={className}
    >
      <span className="flex min-h-[62px] w-full min-w-0 flex-wrap items-center gap-x-4 gap-y-2 py-3 transition-colors duration-300 in-data-search-highlight:bg-accent">
        {lead && <RowLead>{lead}</RowLead>}{text}{trailing}
      </span>
    </RowButton>;
  }

  // A row that both opens a page and carries an action (Install next to a
  // chevron) cannot nest one button inside another, so the open action is a
  // full-bleed button underneath and the action sits above it. One accessible
  // name each, and the whole row is still the target for "open this".
  if (onOpen) {
    return <div data-settings-row={anchor} className={cn("relative flex min-h-[62px] flex-wrap items-center gap-x-4 gap-y-2 py-3", ROW_HIGHLIGHT, className)}>
      <RowButton
        size="bare"
        shape="app"
        disabled={disabled}
        aria-label={openLabel ?? (typeof label === "string" ? label : "Open")}
        onClick={onOpen}
        className="absolute inset-0 z-0"
      />
      {lead && <span className="pointer-events-none relative z-10"><RowLead>{lead}</RowLead></span>}
      <span className="pointer-events-none relative z-10 flex min-w-0 flex-1 basis-40">{text}</span>
      <span className="relative z-10 flex max-w-full shrink-0 flex-wrap items-center gap-2">{trailing}</span>
    </div>;
  }

  return <div data-settings-row={anchor} className={cn("flex min-h-[62px] flex-wrap items-center gap-x-4 gap-y-2 py-3", ROW_HIGHLIGHT, indent && "pl-9", disabled && "opacity-45", className)}>
    {lead && <RowLead>{lead}</RowLead>}{text}{trailing}
  </div>;
}

/** A row whose control needs the full width beneath the label: an editor, a
 *  textarea, a wizard step. Still a row of the same list. */
export function SettingsBlockRow({ label, description, children, action, className, anchor }: {
  label?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  anchor?: string;
}) {
  return <div data-settings-row={anchor} className={cn("py-4", ROW_HIGHLIGHT, className)}>
    {(label || action) && <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1.5">
      <div className="min-w-0 flex-1 basis-40">
        {label && <span className="block text-ui font-medium text-foreground">{label}</span>}
        {description && <span className="mt-1 block text-meta leading-relaxed text-foreground/65">{description}</span>}
      </div>
      {action}
    </div>}
    {children}
  </div>;
}

/** The brief confirmation beside a control after the host stored its value. */
export function SavedFlash() {
  return <span role="status" className="flex shrink-0 items-center gap-1 text-meta text-success">
    <Check size={13} strokeWidth={1.6} aria-hidden="true" />Saved
  </span>;
}

/**
 * The 1.5 second confirmation a switch or select row shows after it persists.
 *
 * Keyed by row so two rows saving at once each keep their own flash, and
 * cleared on unmount so a page change cannot fire a timer into a dead tree.
 */
export function useSavedFlash(): [(key: string) => boolean, (key: string) => void] {
  const [flashed, setFlashed] = useState<Record<string, number>>({});
  const timers = useRef<number[]>([]);
  useEffect(() => () => { for (const id of timers.current) window.clearTimeout(id); }, []);
  const flash = useCallback((key: string) => {
    setFlashed(current => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
    timers.current.push(window.setTimeout(() => {
      setFlashed(current => {
        const next = { ...current };
        const remaining = (next[key] ?? 1) - 1;
        if (remaining <= 0) delete next[key]; else next[key] = remaining;
        return next;
      });
    }, 1500));
  }, []);
  const isFlashed = useCallback((key: string) => (flashed[key] ?? 0) > 0, [flashed]);
  return [isFlashed, flash];
}

/* ── controls ─────────────────────────────────────────────────────────────── */

export function Switch({ checked, onChange, disabled, label }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return <SwitchControl checked={checked} disabled={disabled} aria-label={label} onCheckedChange={onChange} />;
}

export type SelectOption = {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  lead?: ReactNode;
  /** Options sharing a group are listed under that label. */
  group?: string;
};

/**
 * A select that renders no native select element: the shared Select primitive
 * with the kit's width and option shape (lead, description, groups). It grows
 * to show the whole chosen value, and drops under the row's label before it
 * would shorten one.
 */
export function Select({ value, options, onChange, disabled, label, placeholder = "Choose", width = "w-full @min-[440px]/settings:w-auto @min-[440px]/settings:min-w-56" }: {
  value: string;
  options: SelectOption[];
  onChange: (next: string) => void;
  disabled?: boolean;
  label: string;
  placeholder?: string;
  width?: string;
}) {
  const selected = options.find(option => option.value === value);
  const groups = [...new Set(options.map(option => option.group))];
  const item = (option: SelectOption) => <SelectItem key={option.value} value={option.value} label={option.label} disabled={option.disabled}>
    <span className="flex min-w-0 items-center gap-2">
      {option.lead}
      <span className="min-w-0 flex-1">
        <span className="block">{option.label}</span>
        {option.description && <span className="mt-0.5 block text-meta text-muted-foreground">{option.description}</span>}
      </span>
    </span>
  </SelectItem>;
  // The width sits on a wrapper: the trigger owns its own box.
  return <span className={cn(width, "inline-flex max-w-full shrink-0")}>
    <SelectRoot
      value={value}
      onValueChange={next => { if (next !== null) onChange(next); }}
      disabled={disabled || options.length === 0}
      items={options}
    >
      <SelectTrigger aria-label={label}>
        {selected?.lead}
        <span className="min-w-0 flex-1 truncate">{selected?.label ?? (value || placeholder)}</span>
      </SelectTrigger>
      {/* Portalled, so the cards' overflow clipping cannot cut it off. */}
      <SelectPopup aria-label={label} align="end" alignItemWithTrigger={false}>
        {groups.length === 1 && groups[0] === undefined
          ? options.map(item)
          : groups.map(group => group === undefined
            ? options.filter(option => option.group === undefined).map(item)
            : <SelectGroup key={group}><SelectGroupLabel>{group}</SelectGroupLabel>{options.filter(option => option.group === group).map(item)}</SelectGroup>)}
      </SelectPopup>
    </SelectRoot>
  </span>;
}

/** A single-line text field. Same box as the select, without the chevron. */
export function Field({ value, onChange, disabled, label, placeholder, type = "text", width = "w-full @min-[440px]/settings:w-56", mono, onKeyDown }: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  label: string;
  placeholder?: string;
  type?: "text" | "password" | "time" | "search";
  width?: string;
  mono?: boolean;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  // The width and the mono face sit on a wrapper: the field owns its own box and type.
  return <span className={cn(width, "inline-flex max-w-full shrink-0", mono && "font-mono")}><Input
    type={type}
    value={value}
    disabled={disabled}
    aria-label={label}
    placeholder={placeholder}
    autoComplete={type === "password" ? "off" : undefined}
    spellCheck={false}
    onKeyDown={onKeyDown}
    onChange={event => onChange(event.target.value)}
  /></span>;
}

/** A field with its name written above it, for a form: the name stays in view
 *  once something is typed. */
export function LabelledField({ hint, width = "w-full", ...field }: React.ComponentProps<typeof Field> & { hint?: string }) {
  return <label className={cn("block min-w-0", width)}>
    <span className="mb-1.5 block text-meta font-medium text-foreground/65">{field.label}{hint && <span className="font-normal"> · {hint}</span>}</span>
    <Field {...field} width="w-full" />
  </label>;
}

/**
 * A whole-number field that saves on change. A value outside `min`..`max` is
 * marked invalid and never sent; a valid one is committed after a short pause
 * or on blur, so typing "120" does not save 1 and then 12.
 */
export function NumberField({ value, min, max, onChange, disabled, label, width = "w-24" }: {
  value: number;
  min: number;
  max: number;
  onChange: (next: number) => void;
  disabled?: boolean;
  label: string;
  width?: string;
}) {
  const [text, setText] = useState(String(value));
  const timer = useRef<number | undefined>(undefined);
  useResetOnChange([value], () => setText(String(value)));
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const parse = (raw: string) => {
    const parsed = raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
  };
  const valid = parse(text) !== null;
  const commit = (raw: string) => {
    window.clearTimeout(timer.current);
    const parsed = parse(raw);
    if (parsed !== null && parsed !== value) onChange(parsed);
  };
  return <span className={cn(width, "inline-flex max-w-full shrink-0 tabular-nums")}><Input
    type="number"
    inputMode="numeric"
    aria-label={label}
    aria-invalid={valid ? undefined : true}
    min={min}
    max={max}
    step={1}
    value={text}
    disabled={disabled}
    onChange={event => {
      const raw = event.target.value;
      setText(raw);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => commit(raw), 400);
    }}
    onBlur={event => commit(event.target.value)}
  /></span>;
}

/** A multi-line editor for a system prompt. Dirties the page; never saves. */
export function TextArea({ value, onChange, disabled, label, placeholder, rows = 8 }: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  label: string;
  placeholder?: string;
  rows?: number;
}) {
  return <div className="flex font-mono"><Textarea
    value={value}
    rows={rows}
    disabled={disabled}
    aria-label={label}
    placeholder={placeholder}
    spellCheck={false}
    onChange={event => onChange(event.target.value)}
    // The primitive sizes to its content, which ignores `rows`; keep the asked height as a floor.
    style={{ minHeight: `calc(${rows}lh + 0.625rem)` }}
  /></div>;
}

/* ── buttons ──────────────────────────────────────────────────────────────── */

/** Filled. Reserved for Save and Connect, and nothing else. These three name
 *  the standard button's looks for a settings page; none restyles it. */
export function PrimaryButton({ children, onClick, disabled, busy, type = "button" }: {
  children: ReactNode; onClick?: () => void; disabled?: boolean; type?: "button" | "submit";
  /** The action is in flight: disabled, and the label wears the skeleton sweep. */
  busy?: boolean;
}) {
  return <Button type={type} disabled={disabled} loading={busy} onClick={onClick}>{children}</Button>;
}

/** Bordered. Install, Repair, Retry, and the wizard's step actions. */
export function GhostButton({ children, onClick, disabled, busy, ariaLabel }: {
  children: ReactNode; onClick?: () => void; disabled?: boolean; ariaLabel?: string;
  /** The action is in flight: disabled, and the label wears the skeleton sweep. */
  busy?: boolean;
}) {
  return <Button variant="outline" aria-label={ariaLabel} disabled={disabled} loading={busy} onClick={onClick}>{children}</Button>;
}

/** Text only. `tone="destructive"` is Remove; the default muted tone is Reset. */
export function TextButton({ children, onClick, disabled, busy, tone = "muted", ariaLabel }: {
  children: ReactNode; onClick?: () => void; disabled?: boolean; busy?: boolean; tone?: "muted" | "destructive"; ariaLabel?: string;
}) {
  return <Button variant={tone === "destructive" ? "destructive-ghost" : "ghost"} aria-label={ariaLabel} disabled={disabled} loading={busy} onClick={onClick}>{children}</Button>;
}

/* ── pills ────────────────────────────────────────────────────────────────── */

export type PillTone = "neutral" | "success" | "warning" | "info" | "destructive";

const PILL_TONE: Record<PillTone, string> = {
  neutral: "bg-foreground/6 text-foreground/70",
  success: "bg-success/10 text-success",
  warning: "bg-warning/10 text-warning",
  info: "bg-info/10 text-info",
  destructive: "bg-destructive/10 text-destructive",
};

/** The one place tint is allowed outside a harness mark, and only for status. */
export function StatusPill({ tone = "neutral", children }: { tone?: PillTone; children: ReactNode }) {
  return <span className={cn("inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-badge px-1.5 py-1 text-meta leading-none", PILL_TONE[tone])}>{children}</span>;
}

/* ── save bar ─────────────────────────────────────────────────────────────── */

/**
 * The page's one save affordance.
 *
 * Every editor and text field on a page routes here, which is what replaced
 * five different save patterns (per-card Save, header Save, bottom Save,
 * autosave, and a global Reset that also deleted agents) with one.
 */
export function SaveBar({ dirty, saving, canSave = true, onSave, onDiscard, label = "Unsaved changes", saveLabel = "Save" }: {
  dirty: boolean;
  /** A request is in flight. Both actions are frozen. */
  saving: boolean;
  /** The draft is incomplete (an empty name), so Save is offered but refused. */
  canSave?: boolean;
  onSave: () => void;
  onDiscard: () => void;
  label?: string;
  saveLabel?: string;
}) {
  if (!dirty) return null;
  return <div className="sticky bottom-0 z-20 mt-8 flex flex-wrap items-center gap-2 border-t border-foreground/12 bg-background py-3">
    <span className="min-w-0 flex-1 text-ui font-medium text-foreground">{label}</span>
    <TextButton onClick={onDiscard} disabled={saving}>Discard</TextButton>
    <PrimaryButton busy={saving} onClick={onSave} disabled={saving || !canSave}>{saveLabel}</PrimaryButton>
  </div>;
}
