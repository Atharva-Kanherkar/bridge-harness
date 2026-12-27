// General: how Bridge looks, its zoom, and what a conversation shows.
//
// The mode is three small windows rather than a select, because it is the one
// setting here whose value is a look. Everything else is a row.

import { useContext, useRef } from "react";
import { CircleCheck, Minus, Plus } from "lucide-react";
import { useThemePreference, type ThemePreference, type ThemeSkin } from "../../theme";
import { useRotatingHeadline } from "../../greetingSettings";
import { useShowWorkerChatsInMissionControl } from "../../missionControlSettings";
import { TOOL_CALLS_IN_CHAT, useAutoExpandEditActivity, useShowThinking, useToolCallsInChat } from "../../transcriptSettings";
import type { CaretBlinking, CaretColor, CaretMotion, CaretStyle, ToolCallsInChat } from "../../protocol/generated/protocol";
import { CARET_BLINKING, CARET_MAX_WIDTH, CARET_MIN_WIDTH, CARET_MOTION, CARET_STYLES, DEFAULT_CARET, sameCaret, useCaretSettings } from "../../caretSettings";
import { ComposerCaretPreview } from "@/components/ui/composer";
import { Select, SettingsFold, SettingsGroup, SettingsNavContext, SettingsPage, SettingsRow, Switch, TextButton } from "./kit";
import { canZoom, stepZoom, useZoomLevel } from "../../zoom";
import { useOmarchyTheme } from "../../omarchy";
import { chordLabel } from "../../keymap";
import { PAGES } from "./sections";
import { radioKeys, WindowPreview, type Ground } from "./WindowPreview";
import { useThemesState, wornTheme } from "../../themes/active";
import { themes } from "../../themes/store";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { SegmentedRadio } from "@/components/ui/segmented";

const MODES: { id: ThemePreference; label: string; hint: string; sidebar: Ground; canvas: Ground }[] = [
  { id: "system", label: "Match macOS", hint: "Follows your system appearance", sidebar: "paper", canvas: "graphite" },
  { id: "light", label: "Light", hint: "Light mode", sidebar: "paper", canvas: "paper" },
  { id: "dark", label: "Dark", hint: "Dark mode", sidebar: "graphite", canvas: "graphite" },
];

const SKINS: { value: ThemeSkin; label: string; hint: string }[] = [
  { value: "graphite", label: "Solid", hint: "A solid window" },
  { value: "vibrancy", label: "Vibrancy", hint: "Sidebar tinted by your desktop" },
];
/* Only offered when the shell has detected Omarchy. */
const OMARCHY_SKIN = { value: "omarchy" as const, label: "Omarchy", hint: "Follows your Omarchy theme" };

const TOOL_CALLS_LABEL: Record<ToolCallsInChat, string> = {
  showAll: "Show all",
  hideSuccessful: "Hide successful",
  hideAll: "Hide all",
  zen: "Zen",
};
const TOOL_CALLS_OPTIONS = TOOL_CALLS_IN_CHAT.map(value => ({ value, label: TOOL_CALLS_LABEL[value] }));

const CARET_STYLE_LABEL: Record<CaretStyle, string> = {
  line: "Line",
  thinLine: "Thin line",
  block: "Block",
  blockOutline: "Block outline",
  underline: "Underline",
  thinUnderline: "Thin underline",
};
const CARET_BLINKING_LABEL: Record<CaretBlinking, string> = {
  blink: "Blink",
  smooth: "Smooth",
  phase: "Phase",
  expand: "Expand",
  solid: "Solid",
};
const CARET_MOTION_LABEL: Record<CaretMotion, { label: string; description?: string }> = {
  off: { label: "Off" },
  explicit: { label: "Explicit", description: "Only when a key or a click moves it" },
  on: { label: "On" },
};
const CARET_COLOR_OPTIONS: { value: CaretColor; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "accent", label: "Accent" },
];
const CARET_STYLE_OPTIONS = CARET_STYLES.map(value => ({ value, label: CARET_STYLE_LABEL[value] }));
const CARET_BLINKING_OPTIONS = CARET_BLINKING.map(value => ({ value, label: CARET_BLINKING_LABEL[value] }));
const CARET_MOTION_OPTIONS = CARET_MOTION.map(value => ({ value, ...CARET_MOTION_LABEL[value] }));
const CARET_WIDTH_OPTIONS = Array.from({ length: CARET_MAX_WIDTH - CARET_MIN_WIDTH + 1 }, (_, index) => {
  const width = String(CARET_MIN_WIDTH + index);
  return { value: width, label: `${width} px` };
});

function CaretGroup() {
  const [caret, setCaret] = useCaretSettings();
  const isDefault = sameCaret(caret, DEFAULT_CARET);
  return <SettingsGroup anchor="caret" label="Caret" note={<ComposerCaretPreview caret={caret} />}>
    <SettingsRow anchor="caret-type" label="Type"
      control={<Select label="Caret type" value={caret.style} options={CARET_STYLE_OPTIONS} onChange={next => setCaret({ ...caret, style: next as CaretStyle })} />} />
    {caret.style === "line" && <SettingsRow anchor="caret-width" label="Width" indent
      control={<SegmentedRadio label="Caret width" value={String(caret.width)} options={CARET_WIDTH_OPTIONS} onChange={next => setCaret({ ...caret, width: Number(next) })} />} />}
    <SettingsRow anchor="caret-blinking" label="Blinking"
      control={<Select label="Caret blinking" value={caret.blinking} options={CARET_BLINKING_OPTIONS} onChange={next => setCaret({ ...caret, blinking: next as CaretBlinking })} />} />
    <SettingsRow anchor="caret-motion" label="Smooth motion" description="Glide the caret to its new place. Off when your Mac reduces motion."
      control={<Select label="Caret smooth motion" value={caret.motion} options={CARET_MOTION_OPTIONS} onChange={next => setCaret({ ...caret, motion: next as CaretMotion })} />} />
    <SettingsRow anchor="caret-color" label="Color"
      control={<>
        {!isDefault && <TextButton onClick={() => setCaret(DEFAULT_CARET)} ariaLabel="Reset caret">Reset</TextButton>}
        <SegmentedRadio label="Caret color" value={caret.color} options={CARET_COLOR_OPTIONS} onChange={next => setCaret({ ...caret, color: next })} />
      </>} />
  </SettingsGroup>;
}

function ModePicker({ value, onChange }: { value: ThemePreference; onChange: (next: ThemePreference) => void }) {
  return <div role="radiogroup" aria-label="Mode" className="mt-3 mb-2 grid gap-4 @min-[580px]/settings:grid-cols-3">
    {MODES.map((mode, index) => {
      const selected = mode.id === value;
      return <RowButton key={mode.id} size="bare" tone="tile" shape="app" role="radio" aria-checked={selected} aria-describedby={`mode-${mode.id}`} tabIndex={selected ? 0 : -1}
        onKeyDown={event => radioKeys(event, index, MODES.length, next => onChange(MODES[next].id))}
        onClick={() => onChange(mode.id)}>
        <span className="flex w-full flex-col items-center gap-4 px-3 py-5">
          <WindowPreview sidebar={mode.sidebar} canvas={mode.canvas} />
          <span className="flex items-center gap-2 text-ui text-foreground">{selected && <CircleCheck size={15} strokeWidth={1.6} aria-hidden="true" />}{mode.label}</span>
          <span id={`mode-${mode.id}`} className="sr-only">{mode.hint}</span>
        </span>
      </RowButton>;
    })}
  </div>;
}

/* The stepper is here because Tauri's own step is not adjustable and the level
   it leaves behind is otherwise only reachable through a chord. */
function ZoomControl({ level, onChange }: { level: number; onChange: (next: number) => void }) {
  return <div className="flex items-center gap-1.5">
    <Button variant="secondary" size="icon" aria-label="Zoom out" disabled={!canZoom(level, -1)} onClick={() => onChange(stepZoom(level, -1))}><Minus aria-hidden="true" /></Button>
    <span aria-live="polite" className="min-w-12 text-center text-ui text-foreground tabular-nums">{Math.round(level * 100)}%</span>
    <Button variant="secondary" size="icon" aria-label="Zoom in" disabled={!canZoom(level, 1)} onClick={() => onChange(stepZoom(level, 1))}><Plus aria-hidden="true" /></Button>
  </div>;
}

export function AppearancePage() {
  const { preference, resolved, setPreference, skin, setSkin } = useThemePreference();
  const [showWorkerChats, setShowWorkerChats] = useShowWorkerChatsInMissionControl();
  const [showThinking, setShowThinking] = useShowThinking();
  const [rotatingHeadline, setRotatingHeadline] = useRotatingHeadline();
  const [autoExpandEditActivity, setAutoExpandEditActivity] = useAutoExpandEditActivity();
  const [toolCallsInChat, setToolCallsInChat] = useToolCallsInChat();
  const toolCallsControl = useRef<HTMLSpanElement>(null);
  const resetToolCalls = () => {
    setToolCallsInChat("showAll");
    // Reset leaves with the choice it undid; the keyboard stays on the row.
    toolCallsControl.current?.querySelector("button")?.focus();
  };
  const open = useContext(SettingsNavContext);
  const [zoom, setZoom] = useZoomLevel();
  const omarchy = useOmarchyTheme();
  const skins: { value: ThemeSkin; label: string; hint: string }[] = omarchy ? [OMARCHY_SKIN, ...SKINS] : SKINS;
  // A stored `omarchy` without a payload renders as Graphite, so say so.
  const shownSkin: ThemeSkin = skin === "omarchy" && !omarchy ? "graphite" : skin;
  const onOmarchy = shownSkin === "omarchy" && omarchy;
  const { library, choice } = useThemesState(themes);
  const theme = wornTheme(library, choice, resolved);
  return <SettingsPage
    title={PAGES.general.label}
  >
    <div>
      <SettingsGroup anchor="mode" label="Appearance" note={onOmarchy
        ? `Following your Omarchy theme${omarchy.themeName ? ` (${omarchy.themeName})` : ""}, which decides light or dark`
        : `Showing ${theme?.name ?? "Paper"}`}>
        <ModePicker value={preference} onChange={setPreference} />
      </SettingsGroup>
      <SettingsGroup className="mt-4">
        {/* Omarchy's skin paints its own colors, so a choice here would do nothing. */}
        {!onOmarchy && open && <SettingsRow label="Theme" description="Colors, and a picture behind your chats if you like"
          control={<Button variant="secondary" onClick={() => open("themes")}>Open Themes</Button>} />}
        <SettingsRow anchor="window-background" label="Window background"
          control={<SegmentedRadio label="Shell" value={shownSkin} options={skins} onChange={setSkin} />} />
        <SettingsRow anchor="zoom" label="Window zoom" description={`Also on ${chordLabel("zoom-in")} and ${chordLabel("zoom-out")}. Kept between launches.`}
          control={<ZoomControl level={zoom} onChange={setZoom} />} />
      </SettingsGroup>
    </div>
    <SettingsGroup label="Conversation">
      <SettingsRow
        anchor="show-thinking"
        label="Show thinking"
        description="Show the text an agent shares while it works. When off, Bridge still shows a working indicator."
        control={<Switch label="Show thinking" checked={showThinking} onChange={setShowThinking} />}
      />
      <SettingsRow
        anchor="edit-activity"
        label="Open edit activity automatically"
        description="Expand file changes as the agent works. When off, short Activity sections with a diff stay closed until you open them."
        control={<Switch label="Open edit activity automatically" checked={autoExpandEditActivity} onChange={setAutoExpandEditActivity} />}
      />
      <SettingsRow
        anchor="rotating-headline"
        label="Rotating headline"
        description="Cycle through different prompts above the message box in a new chat. When off, one line stays put."
        control={<Switch label="Rotating headline" checked={rotatingHeadline} onChange={setRotatingHeadline} />}
      />
    </SettingsGroup>
    <CaretGroup />
    <SettingsGroup label="Activity">
      <SettingsRow
        anchor="tool-calls"
        label="Tool calls in chat"
        description="Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show."
        control={<>
          {toolCallsInChat !== "showAll" && <TextButton onClick={resetToolCalls} ariaLabel="Reset tool calls in chat">Reset</TextButton>}
          <span ref={toolCallsControl} className="contents"><Select label="Tool calls in chat" value={toolCallsInChat} options={TOOL_CALLS_OPTIONS} onChange={next => setToolCallsInChat(next as ToolCallsInChat)} /></span>
        </>}
      />
    </SettingsGroup>
    <SettingsFold>
      <SettingsGroup label="Mission Control">
        <SettingsRow
          anchor="mission-control"
          label="Show worker chats in Mission Control"
          description="Only your main chat appears by default. Turn on to also show chats for background tasks."
          control={<Switch label="Show worker chats in Mission Control" checked={showWorkerChats} onChange={setShowWorkerChats} />}
        />
      </SettingsGroup>
    </SettingsFold>
  </SettingsPage>;
}
