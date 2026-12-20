import clsx from "clsx";
import { Kbd } from "@/components/ui/kbd";
import { chordLabel } from "../keymap";

export type ComposerKeyState = "idle" | "steer" | "queue" | "shell";

export type ComposerKeyHint = { keys: string; label: string };

export function composerKeyHints(state: ComposerKeyState): ComposerKeyHint[] {
  if (state === "idle") return [{ keys: "↵", label: "Send" }, { keys: "⇧↵", label: "New line" }];
  if (state === "shell") return [{ keys: "↵", label: "Run" }, { keys: "⇧↵", label: "New line" }];
  return [{ keys: "↵", label: state === "steer" ? "Steer" : "Queue" }, { keys: chordLabel("interrupt-turn"), label: "Stop" }];
}

export function ComposerKeyHints({ state, className }: { state: ComposerKeyState; className?: string }) {
  return (
    <span data-composer-keys={state} className={clsx("inline-flex items-center gap-3 text-caption text-faint", className)}>
      {composerKeyHints(state).map(hint => (
        <span key={hint.label} className="inline-flex items-center gap-1">
          <Kbd>{hint.keys}</Kbd>
          {hint.label}
        </span>
      ))}
    </span>
  );
}
