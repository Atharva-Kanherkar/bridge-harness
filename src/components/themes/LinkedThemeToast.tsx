import { Palette } from "lucide-react";
import type { LinkedTheme } from "../../themes/fromLink";
import { useAppearance } from "../../appearance";
import { ToastCard, ToastGroup } from "../ToastCard";
import { Button } from "@/components/ui/button";

// A theme came in from its web page and is on. Undo puts back what was there.

export const LINKED_THEME_TOAST_TTL_MS = 15_000;

export function LinkedThemeToast({ added, onUndo, onOpen, onDismiss }: { added: LinkedTheme; onUndo: () => void; onOpen: () => void; onDismiss: () => void }) {
  const omarchy = useAppearance().includes(" omarchy ");
  return <ToastGroup>
    <ToastCard
      toastKey={added.theme.id}
      durationMs={LINKED_THEME_TOAST_TTL_MS}
      onDismiss={onDismiss}
      icon={<Palette size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />}
      body={<>
        <span className="block text-ui font-medium leading-snug text-foreground">{added.theme.name} added</span>
        <span className="mt-0.5 block text-meta text-muted-foreground">{omarchy ? "Bridge follows your Omarchy theme now, so it does not show yet." : "Bridge is wearing it now."}</span>
      </>}
      footer={<div className="mt-2 flex items-center gap-3 text-meta font-medium">
        <Button variant="link" size="inline" onClick={onOpen}>Open Themes</Button>
        <Button variant="link" size="inline" onClick={onUndo}>Undo</Button>
      </div>}
    />
  </ToastGroup>;
}
