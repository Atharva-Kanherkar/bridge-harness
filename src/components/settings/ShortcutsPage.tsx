// Every key Bridge answers to, and the one place to change them. The rows come
// from the keymap, so a command cannot exist without showing up here.

import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { useEscapeStopBehavior } from "../../escapeStopSettings";
import { chordFromStroke, formatChord, isCustomized, isRebindable, SHORTCUT_GROUPS, shortcutsInGroup, type ChordProblem, type CommandId } from "../../keymap";
import { isMacPlatform, MAC_GLYPHS } from "../../lib/platform";
import { rebind, resetAllChords, resetChord, setHoldSpaceToDictate, setRecordingChord, useHoldSpaceToDictate, useShortcutRevision } from "../../shortcutSettings";
import { PAGES } from "./sections";
import { Segmented, SettingsGroup, SettingsPage, SettingsRow, Switch } from "./kit";

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"]);

function problemText(problem: ChordProblem): string {
  if (problem.kind === "modifier") return `Include ${isMacPlatform() ? MAC_GLYPHS.meta : "Ctrl"} in the shortcut.`;
  if (problem.kind === "reserved") return "The system or text editing uses that one. Try another.";
  return `Already used by ${problem.by.label}.`;
}

export function ShortcutsPage() {
  useShortcutRevision();
  const holdSpace = useHoldSpaceToDictate();
  const [escapeStop, setEscapeStop] = useEscapeStopBehavior();
  const [recording, setRecording] = useState<CommandId>();
  const [problem, setProblem] = useState<{ id: CommandId; text: string }>();

  useEffect(() => {
    if (!recording) return;
    setRecordingChord(true);
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || MODIFIER_KEYS.has(event.key)) return;
      if (event.key === "Escape") { setRecording(undefined); setProblem(undefined); return; }
      const chord = chordFromStroke(event);
      const refused = chord ? rebind(recording, chord) : undefined;
      if (chord && !refused) { setRecording(undefined); setProblem(undefined); return; }
      setProblem({ id: recording, text: refused ? problemText(refused) : "That key can't be used. Try another." });
    };
    const stop = () => setRecording(undefined);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", stop);
    return () => {
      setRecordingChord(false);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", stop);
    };
  }, [recording]);

  const anyCustom = SHORTCUT_GROUPS.some(group => shortcutsInGroup(group).some(shortcut => isCustomized(shortcut.id)));

  return <SettingsPage
    title={PAGES.shortcuts.label}
    description={PAGES.shortcuts.description}
    action={anyCustom && <Button variant="outline" onClick={() => { resetAllChords(); setRecording(undefined); setProblem(undefined); }}>Reset all</Button>}
  >
    <SettingsGroup label="Message box">
      <SettingsRow
        anchor="hold-space"
        label="Hold Space to dictate"
        description="Hold the space bar for half a second to talk, and let go to finish. A quick tap still types a space."
        control={<Switch label="Hold Space to dictate" checked={holdSpace} onChange={setHoldSpaceToDictate} />}
      />
      <SettingsRow
        anchor="escape-to-stop"
        label="Stop with Esc"
        description="How many times to press Esc in the message box to stop the agent. The Stop button always takes one click."
        control={<Segmented
          label="Stop with Esc"
          value={escapeStop}
          options={[{ value: "confirm", label: "Press twice" }, { value: "stop", label: "Press once" }, { value: "ignore", label: "Do nothing" }]}
          onChange={setEscapeStop}
        />}
      />
    </SettingsGroup>
    {SHORTCUT_GROUPS.map((group, index) => <SettingsGroup key={group} label={group} anchor={index === 0 ? "chords" : undefined}>
      {shortcutsInGroup(group).map(shortcut => {
        const active = recording === shortcut.id;
        const note = problem?.id === shortcut.id ? problem.text : undefined;
        return <SettingsRow
          key={shortcut.id}
          label={shortcut.label}
          description={note ? <span role="alert" className="text-destructive">{note}</span> : undefined}
          control={isRebindable(shortcut)
            ? <span className="flex items-center gap-1.5">
                {isCustomized(shortcut.id) && !active && <Button variant="ghost" size="icon" aria-label={`Reset ${shortcut.label}`} tooltip="Reset to default" onClick={() => {
                  const refused = resetChord(shortcut.id);
                  setProblem(refused && { id: shortcut.id, text: problemText(refused) });
                }}><RotateCcw aria-hidden="true" /></Button>}
                <Button variant="outline" aria-label={active ? `Press new keys for ${shortcut.label}` : `Change ${shortcut.label}, now ${formatChord(shortcut)}`} aria-pressed={active}
                  onClick={() => { setProblem(undefined); setRecording(active ? undefined : shortcut.id); }}
                >{active ? "Press keys, or Esc" : formatChord(shortcut)}</Button>
              </span>
            : <Kbd>{formatChord(shortcut)}</Kbd>}
        />;
      })}
    </SettingsGroup>)}
  </SettingsPage>;
}
