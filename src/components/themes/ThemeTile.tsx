// A theme as a small Bridge window to click: all of Bridge tries it on at once,
// and the bar on top (TrialBar.tsx) puts it back or keeps it.
import type { ReactNode } from "react";
import { CircleCheck, Paintbrush } from "lucide-react";
import type { ThemeAppearance, ThemeFile } from "../../protocol/generated/protocol";
import { halvesOf } from "../../themes/draft";
import { trials, useTrial } from "../../themes/trying";
import { RowButton } from "@/components/ui/row";
import { TileWindow } from "../settings/WindowPreview";
import { groundOf, previewColors } from "./previewColors";

export interface TileProps {
  /** Null is Paper, Bridge's own light look. */
  theme: ThemeFile | null;
  name: string;
  /** Who made it. */
  by?: string | null;
  /** The mode the person is looking at. A theme without it is shown in the one it has. */
  half: ThemeAppearance;
  /** Names the tile among all of them, so that one is on at a time. */
  card: string;
  /** What Bridge wears now. */
  worn: boolean;
  /** Keeps the theme for `half`. Answers what is in the way. */
  onKeep: (half: ThemeAppearance) => Promise<string | null>;
  /** Trying is not possible at the moment. */
  disabled?: boolean;
  /** One more fact, such as how many people added it. */
  note?: string;
  /** What else can be done with it, beside its name. */
  menu?: ReactNode;
  onProblem: (text: string) => void;
}

export function ThemeTile({ theme, name, by, half: wanted, card, worn, onKeep, disabled, note, menu, onProblem }: TileProps) {
  const trial = useTrial();
  const trying = trial?.card === card;
  const half = !theme || halvesOf(theme).includes(wanted) ? wanted : theme.appearance;
  const press = () => {
    if (trying) return trials.stop();
    onProblem("");
    if (worn) {
      // It is on already: show it, without another theme over it.
      trials.stop();
      return;
    }
    if (!theme) {
      trials.stop();
      void onKeep(half).then(problem => { if (problem) onProblem(problem); });
      return;
    }
    if (!trials.start({ card, theme, half, keep: () => onKeep(half) })) onProblem("Bridge can't show it right now. Close the theme editor, or try again in a moment.");
  };
  return <li data-theme-tile={worn ? "worn" : trying ? "trying" : "new"} className="group/tile min-w-0">
    <RowButton size="bare" tone="tile" shape="app" disabled={disabled} aria-pressed={trying || (worn && !trial)} aria-label={`${worn ? "On now" : trying ? "Put back" : theme ? "Try on" : "Use"}: ${name}`} onClick={press}>
      <TileWindow ground={groundOf(half)} colors={theme ? previewColors(theme, half) : undefined} picture={theme?.picture} />
      {(worn || trying) && <span aria-hidden="true" className="absolute top-2 right-2 flex items-center gap-1 rounded-full bg-popover px-2 py-0.5 text-caption text-popover-foreground shadow-md">
        {worn ? <CircleCheck className="size-3" /> : <Paintbrush className="size-3" />}{worn ? "On" : "Trying"}
      </span>}
    </RowButton>
    <div className="mt-1.5 flex min-h-8 items-center gap-1 pl-0.5">
      <p className="m-0 min-w-0 flex-1 text-ui text-foreground"><span className="block truncate">{name}</span>{(by || note) && <span className="block truncate text-meta text-foreground/65">{[by && `by ${by}`, note].filter(Boolean).join(", ")}</span>}</p>
      {menu}
    </div>
  </li>;
}

export const TILES = "grid grid-cols-2 gap-x-4 gap-y-4 @min-[580px]/settings:grid-cols-3";
