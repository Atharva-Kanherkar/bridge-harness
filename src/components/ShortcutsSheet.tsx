import { Keyboard } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { formatChord, SHORTCUT_GROUPS, shortcutsInGroup } from "../keymap";
import { HOLD_SPACE_KEYS, useHoldSpaceToDictate, useShortcutRevision } from "../shortcutSettings";
import { ESCAPE_STOP_KEYS, useEscapeStopBehavior } from "../escapeStopSettings";

// The cheatsheet is rendered from the keymap, never from a second list. A
// shortcut that exists but is not written down here would mean the table and
// the sheet had drifted, which is the thing the table exists to prevent.

function Chord({ keys }: { keys: string }) {
  return <kbd className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-caption font-medium text-foreground">
    {keys}
  </kbd>;
}

export function ShortcutsSheet({ open, onClose, onCustomize }: { open: boolean; onClose: () => void; /** Opens the settings page that changes them. */ onCustomize?: () => void }) {
  useShortcutRevision();
  const holdSpace = useHoldSpaceToDictate();
  const [escapeStop] = useEscapeStopBehavior();
  const escapeKeys = ESCAPE_STOP_KEYS[escapeStop]?.sheet;
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent aria-label="Keyboard shortcuts">
      <DialogHeader>
        <div className="flex items-start gap-3">
          <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-tile bg-muted text-foreground"><Keyboard size={16} aria-hidden="true" /></span>
          <div>
            <DialogTitle>Keyboard shortcuts</DialogTitle>
            <DialogDescription className="mt-1">Every command Bridge answers to. The same bindings sit in the menu bar.</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          {SHORTCUT_GROUPS.map(group => <section key={group} aria-label={group}>
            <h3 className="mb-1.5 text-meta font-medium text-muted-foreground">{group}</h3>
            <ul className="grid gap-0.5">
              {shortcutsInGroup(group).map(shortcut => <li key={shortcut.id} className="flex min-h-8 items-center gap-3 rounded-lg px-1.5 py-1 text-meta text-muted-foreground">
                <span className="min-w-0 flex-1 truncate text-foreground">{shortcut.label}</span>
                {shortcut.id === "interrupt-turn" && escapeKeys && <Chord keys={escapeKeys} />}
                <Chord keys={formatChord(shortcut)} />
              </li>)}
              {group === "Chat" && holdSpace && <li className="flex min-h-8 items-center gap-3 rounded-lg px-1.5 py-1 text-meta text-muted-foreground">
                <span className="min-w-0 flex-1 truncate text-foreground">Dictate</span>
                <Chord keys={HOLD_SPACE_KEYS} />
              </li>}
            </ul>
          </section>)}
          {onCustomize && <Button variant="outline" className="justify-self-start" onClick={onCustomize}>Change shortcuts</Button>}
        </div>
      </DialogPanel>
    </DialogContent>
  </Dialog>;
}
