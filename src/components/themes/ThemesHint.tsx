// Says once, on the New chat screen, that Bridge can look different. Opening
// Themes or dismissing the line puts it away for good.
import { useState } from "react";
import { Paintbrush } from "lucide-react";
import { useOmarchyTheme } from "../../omarchy";
import { useThemesState } from "../../themes/active";
import { themes } from "../../themes/store";
import { Button } from "@/components/ui/button";

export const THEMES_HINT_KEY = "bridge.themesHint";

function wasSeen(): boolean {
  try {
    return localStorage.getItem(THEMES_HINT_KEY) !== null;
  } catch {
    // Without storage it would come back every time.
    return true;
  }
}

export function ThemesHint({ onOpen }: { onOpen: () => void }) {
  const [seen, setSeen] = useState(wasSeen);
  const { library, choice } = useThemesState(themes);
  const omarchy = useOmarchyTheme();
  const putAway = () => {
    setSeen(true);
    try {
      localStorage.setItem(THEMES_HINT_KEY, "seen");
    } catch {
      // Put away for as long as this window is open.
    }
  };
  // Whoever has a theme on knows about them already.
  if (seen || omarchy || !library || choice.light || choice.dark) return null;
  return <aside aria-label="Themes" className="mt-6 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-border px-3.5 py-2.5">
    <Paintbrush className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    <p className="m-0 min-w-0 flex-1 basis-56 text-ui text-foreground">Make Bridge look the way you like. Describe it, or pick a theme.</p>
    <Button variant="ghost" size="compact" onClick={putAway}>Dismiss</Button>
    <Button variant="secondary" size="compact" onClick={() => { putAway(); onOpen(); }}>Open Themes</Button>
  </aside>;
}
