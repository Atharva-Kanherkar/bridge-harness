// The panel a theme is made in. It floats over Bridge, so the person sees the
// colors on their own chats while they change them. Laid out after T3 Code's
// ThemeEditorPanel.tsx at 39bff0816bc46d55cc957d49cfb7530c5088e094 (MIT, see
// THIRD_PARTY_NOTICES.md); what it does is in src/themes/editor.ts.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Plus, X } from "lucide-react";
import type { ThemeAppearance } from "../../protocol/generated/protocol";
import { paletteFrom } from "../../themes/active";
import { cssFault } from "../../themes/css";
import { cssOnPage } from "../../themes/wornCss";
import { COLOR_GROUPS, halvesOf, isFromTwoColors, movedColors } from "../../themes/draft";
import { themeEditor, useThemeEditor, type EditorState, type ThemeEditorStore } from "../../themes/editor";
import type { ThemeColorRole } from "../../themes/roles";
import { completeColors } from "../../themes/tokens";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ColorButton, Swatch } from "./ColorPicker";
import { PictureFields } from "./PictureFields";

const MODE: Record<ThemeAppearance, string> = { light: "Light", dark: "Dark" };
const TWO = [{ title: "", colors: [{ role: "canvas", label: "Background" }, { role: "accent", label: "Accent" }] }] as const;
const MARGIN = 8;
const HEADER = 48;

/** The panel in its place in the window, moved by its header or by arrow keys on it. */
function usePlace() {
  const panel = useRef<HTMLDivElement>(null);
  const grip = useRef<{ id: number; x: number; y: number } | null>(null);
  const [place, setPlace] = useState<{ x: number; y: number } | null>(null);
  const put = (x: number, y: number) => {
    const width = panel.current?.offsetWidth ?? 0;
    // The header always stays in reach, however small the window gets.
    setPlace({ x: Math.max(MARGIN, Math.min(x, window.innerWidth - width - MARGIN)), y: Math.max(MARGIN, Math.min(y, window.innerHeight - HEADER)) });
  };
  const latest = useRef(put);
  useEffect(() => { latest.current = put; });
  useEffect(() => {
    const onResize = () => {
      const box = panel.current?.getBoundingClientRect();
      if (box && panel.current?.style.left) latest.current(box.left, box.top);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const stop = () => { grip.current = null; };
  return {
    panel,
    style: place ? { left: place.x, top: place.y } : undefined,
    handle: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        const box = panel.current?.getBoundingClientRect();
        if (!box || event.button !== 0 || (event.target as Element).closest("button")) return;
        grip.current = { id: event.pointerId, x: event.clientX - box.left, y: event.clientY - box.top };
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        if (grip.current?.id === event.pointerId) put(event.clientX - grip.current.x, event.clientY - grip.current.y);
      },
      onPointerUp: stop,
      onPointerCancel: stop,
    },
  };
}

function ColorField({ editor, state, role, label, value }: { editor: ThemeEditorStore; state: EditorState; role: ThemeColorRole; label: string; value: string }) {
  // While it has the focus the field shows what is typed: `#abc` is a color on the way to `#abcdef`.
  const [draft, setDraft] = useState<string | null>(null);
  const before = useRef(state.theme);
  const wrong = state.typed[role];
  const text = draft ?? wrong ?? value;
  const problem = `${role}-problem`;
  return <div className="py-1.5">
    <div className="flex items-center gap-2.5">
      <span className="min-w-0 flex-1 truncate text-ui text-foreground">{label}</span>
      <ColorButton label={label} value={value}
        onOpen={() => { before.current = state.theme; }}
        onCancel={() => editor.restore(before.current)}
        onPick={(color, dragged) => editor.setColor(role, color, dragged)} />
      <span className="w-26 shrink-0"><Input mono size="sm" spellCheck={false} autoComplete="off" aria-label={`${label} color`} value={text}
        aria-invalid={wrong !== undefined && draft === null ? true : undefined} aria-describedby={wrong !== undefined ? problem : undefined}
        onFocus={() => setDraft(text)}
        onBlur={() => setDraft(null)}
        onChange={event => { setDraft(event.target.value); editor.setColor(role, event.target.value); }} /></span>
    </div>
    {wrong !== undefined && draft === null && <p id={problem} role="alert" className="mt-1 text-meta text-destructive">This is not a color. Use one like #8a4fff.</p>}
  </div>;
}

function Moved({ theme, half }: Pick<EditorState, "theme" | "half">) {
  const [open, setOpen] = useState(false);
  const moved = movedColors(paletteFrom(theme, half)?.moved ?? {});
  if (!moved.length) return null;
  return <div className="pt-3">
    <Button variant="ghost" size="compact" className="-ml-2" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}{moved.length === 1 ? "1 color" : `${moved.length} colors`} adjusted to stay readable</Button>
    {open && <ul aria-label="Adjusted colors" className="mt-1.5 list-none space-y-1.5 p-0">
      {moved.map(({ label, from, to }) => <li key={label} className="flex items-center gap-2 text-meta text-foreground/75">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <Swatch color={from} /><span aria-hidden="true">→</span><Swatch color={to} />
        <span className="sr-only">from {from} to {to}</span>
      </li>)}
    </ul>}
  </div>;
}

/** The theme's own CSS, with what Bridge does not take from it said under it. */
function CssField({ editor, css }: { editor: ThemeEditorStore; css: string }) {
  const [open, setOpen] = useState(!!css);
  /** Blank text, which the theme does not keep. */
  const [blank, setBlank] = useState("");
  const fault = css ? cssFault(css) : null;
  const leftOut = useMemo(() => (css && !fault ? cssOnPage(css).leftOut : []), [css, fault]);
  return <section aria-label="Custom CSS" className="border-t border-border pt-3">
    <Button variant="ghost" size="compact" className="-ml-2" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
      Custom CSS
    </Button>
    {open && <div className="mt-2 space-y-2">
      <Note>Styles the chat and the sidebar, and goes with the theme when you share it. CSS made for T3 Code fits.</Note>
      <Textarea
        size="sm"
        rows={6}
        spellCheck={false}
        aria-label="Custom CSS"
        aria-invalid={fault ? true : undefined}
        aria-describedby="theme-css-problem"
        placeholder={'[data-slot="sidebar"] { background: #111; }'}
        value={css || blank}
        onChange={event => { setBlank(event.target.value.trim() ? "" : event.target.value); editor.setCss(event.target.value); }}
      />
      <p id="theme-css-problem" role={fault ? "alert" : "status"} className={fault ? "text-meta text-destructive" : "text-meta text-foreground/65 empty:hidden"}>
        {fault ? `${fault[0].toUpperCase()}${fault.slice(1)}.` : leftOut.length > 0 ? `Not used, because a theme only changes how things look: ${leftOut.join(", ")}.` : null}
      </p>
    </div>}
  </section>;
}

const Note = ({ children }: { children: ReactNode }) => <p className="text-meta leading-relaxed text-foreground/65">{children}</p>;

export function ThemeEditor({ editor = themeEditor }: { editor?: ThemeEditorStore }) {
  const state = useThemeEditor(editor);
  return state && <Panel editor={editor} state={state} />;
}

function Panel({ editor, state }: { editor: ThemeEditorStore; state: EditorState }) {
  const { theme, base, half, every } = state;
  const { panel, style, handle } = usePlace();
  const [small, setSmall] = useState(false);
  const [filter, setFilter] = useState("");
  const colors = completeColors(theme, half)!;
  const halves = halvesOf(theme);
  const missing = halves.length === 1 ? (halves[0] === "light" ? "dark" : "light") : null;
  const replaces = editor.replaces();
  const wanted = filter.trim().toLowerCase();
  const groups = (every ? COLOR_GROUPS : TWO)
    .map(group => ({ ...group, colors: group.colors.filter(({ label }) => !every || `${group.title} ${label}`.toLowerCase().includes(wanted)) }))
    .filter(group => group.colors.length > 0);
  const title = base ? "Edit theme" : "New theme";

  const onKeyDown = (event: KeyboardEvent) => {
    // Popups opened from here have their own Escape, and an input method needs its own as well.
    if (event.key !== "Escape" || event.defaultPrevented || !panel.current?.contains(event.target as Node)) return;
    event.stopPropagation();
    if (!event.repeat && !event.nativeEvent.isComposing) editor.leave();
  };

  // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- a dialog hears Escape from everything in it
  return <div ref={panel} role="dialog" aria-label={title} data-theme-editor="" style={style} onKeyDown={onKeyDown}
    className={`fixed z-40 flex w-88 max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-float border border-border bg-popover text-popover-foreground shadow-lg ${style ? "" : "right-4 bottom-4"} ${small ? "" : "max-h-[min(42rem,calc(100dvh-5rem))]"}`}>
    <div {...handle} className="flex shrink-0 cursor-grab touch-none items-center gap-1 border-b border-border py-2 pr-2 pl-4 active:cursor-grabbing">
      <h2 className="min-w-0 flex-1 truncate text-ui font-medium">{theme.name.trim() || title}</h2>
      <Button variant="ghost" size="icon-compact" aria-label={small ? "Show the theme editor" : "Shrink the theme editor"} aria-expanded={!small} onClick={() => setSmall(!small)}>{small ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}</Button>
      <Button variant="ghost" size="icon-compact" aria-label="Close the theme editor" onClick={editor.leave}><X aria-hidden="true" /></Button>
    </div>
    {!small && <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
      {state.leftOutCss && <Note>The CSS of this file was left out: {state.leftOutCss}.</Note>}
      {!theme.picture && theme.css?.includes("--theme-background-image") && <Note>This theme is made for a picture. Open its picture together with the file, or add one below.</Note>}
      <label className="block">
        <span className="mb-1.5 block text-meta font-medium text-foreground/65">Name</span>
        {/* oxlint-disable-next-line jsx-a11y/no-autofocus -- the panel was just opened to do this */}
        <Input autoFocus value={theme.name} placeholder="Rosewood" spellCheck={false} aria-invalid={state.nameError ? true : undefined} aria-describedby="theme-name-problem" onChange={event => editor.setName(event.target.value)} />
        <span id="theme-name-problem" role={state.nameError ? "alert" : undefined} className="mt-1 block text-meta text-destructive empty:hidden">{state.nameError}</span>
      </label>
      <div className="flex items-center justify-between gap-3">
        <Segmented label="Mode to edit" value={half} options={halves.map(each => ({ value: each, label: MODE[each] }))} onChange={editor.setHalf} />
        {missing
          ? <Button variant="ghost" size="compact" onClick={editor.addHalf}><Plus aria-hidden="true" />{`Add ${missing} colors`}</Button>
          : <Button variant="ghost" size="compact" onClick={editor.removeHalf}>{`Remove ${half} colors`}</Button>}
      </div>
      <PictureFields editor={editor} state={state} />
      <div>
        <div className="flex items-center justify-between gap-3 pb-1.5">
          <h3 className="text-meta font-medium text-foreground/65">Colors</h3>
          <label className="flex items-center gap-2 text-meta text-foreground/75">Every color<Switch checked={every} onCheckedChange={editor.setEvery} aria-label="Change every color on its own" /></label>
        </div>
        {!every && <Note>{isFromTwoColors(theme, half) ? "Bridge works out the other colors from these two." : "Changing one of these makes the other colors again from both."}</Note>}
        {every && <Input type="search" size="sm" value={filter} placeholder="Find a color" aria-label="Find a color" onChange={event => setFilter(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape" && filter) { event.stopPropagation(); setFilter(""); } }} />}
        {groups.map(group => <section key={group.title} aria-label={group.title || "Colors"} className="pt-2">
          {group.title && <h4 className="pt-1 text-meta text-foreground/65">{group.title}</h4>}
          {group.colors.map(({ role, label }) => <ColorField key={`${half} ${role}`} editor={editor} state={state} role={role} label={label} value={colors[role]} />)}
        </section>)}
        {!groups.length && <p className="py-3 text-meta text-foreground/65">No color has that name.</p>}
        <Moved theme={theme} half={half} />
      </div>
      <CssField key={`css ${state.opened}`} editor={editor} css={theme.css ?? ""} />
    </div>}
    {!small && <div className="shrink-0 border-t border-border px-4 py-3">
      {state.error && <p role="alert" className="pb-2 text-meta text-destructive">{state.error}</p>}
      {state.leaving
        ? <div role="alertdialog" aria-label="Close without saving" className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-meta">Close without saving?</span>
          {/* oxlint-disable-next-line jsx-a11y/no-autofocus -- the question was just asked, and Escape has to answer it */}
          <Button autoFocus variant="ghost" onClick={editor.stay}>Keep editing</Button>
          <Button variant="destructive" onClick={editor.discard}>Discard</Button>
        </div>
        : <div className="flex items-center justify-end gap-2">
          {replaces && <span className="min-w-0 flex-1 text-meta text-foreground/75">You already have a theme called {replaces.name}.</span>}
          <Button variant="ghost" onClick={editor.leave}>Cancel</Button>
          <Button loading={state.saving} disabled={!theme.name.trim() || (!!base && !state.changed)} onClick={() => void editor.save()}>{base ? "Save changes" : replaces ? "Replace it" : "Save theme"}</Button>
        </div>}
    </div>}
  </div>;
}
