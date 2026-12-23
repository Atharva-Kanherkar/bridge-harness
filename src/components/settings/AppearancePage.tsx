// General: how Bridge looks, its zoom, and what a conversation shows.
//
// The mode is three small windows rather than a select, because it is the one
// setting here whose value is a look. Everything else is a row.

import { useContext, useRef } from "react";
import { CircleCheck, Minus, Plus } from "lucide-react";
import { useThemePreference, type ThemePreference, type ThemeSkin } from "../../theme";
import { useShowWorkerChatsInMissionControl } from "../../missionControlSettings";
import { TOOL_CALLS_IN_CHAT, useAutoExpandEditActivity, useShowThinking, useToolCallsInChat } from "../../transcriptSettings";
import type { ToolCallsInChat } from "../../protocol/generated/protocol";
import { Select, SettingsFold, SettingsGroup, SettingsNavContext, SettingsPage, SettingsRow, Switch, TextButton } from "./kit";
import { canZoom, stepZoom, useZoomLevel } from "../../zoom";
import { useOmarchyTheme } from "../../omarchy";
import { chordLabel } from "../../keymap";
import { PAGES } from "./sections";
import { radioKeys, WindowPreview, type Ground } from "./WindowPreview";
import { allThemes, useThemesState } from "../../themes/active";
import { themes } from "../../themes/store";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { SegmentedRadio } from "@/components/ui/segmented";

const MODES: { id: ThemePreference; label: string; hint: string; sidebar: Ground; canvas: Ground }[] = [
  { id: "system", label: "Match macOS", hint: "Follows your system appearance", sidebar: "paper", canvas: "graphite" },
  { id: "light", label: "Paper", hint: "Light mode", sidebar: "paper", canvas: "paper" },
  { id: "dark", label: "Graphite", hint: "Dark mode", sidebar: "graphite", canvas: "graphite" },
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
  const theme = allThemes(library).find(each => each.id === choice[resolved]);
  return <SettingsPage
    title={PAGES.general.label}
  >
    <div>
      <SettingsGroup anchor="mode" label="Appearance" note={onOmarchy
        ? `Following your Omarchy theme${omarchy.themeName ? ` (${omarchy.themeName})` : ""}, which decides light or dark`
        : `Showing ${theme?.name ?? (resolved === "dark" ? "Graphite" : "Paper")}`}>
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
    </SettingsGroup>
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
