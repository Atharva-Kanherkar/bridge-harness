import { VenetianMask } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { harnessLabel } from "../utils";

/** What the toggle promises, in one sentence. */
export const INCOGNITO_DESCRIPTION = "A temporary chat outside any project. Bridge erases it when you end it or quit Bridge, and it never reaches search, memory or titles.";

/** Harnesses Bridge launches in their own keep-nothing mode. Any other harness
 *  may still keep its own transcript of the chat. */
const KEEPS_NOTHING = new Set(["claude", "codex", "opencode", "pi"]);

export function harnessKeepsNothing(harness: string): boolean {
  return KEEPS_NOTHING.has(harness);
}

/** The new-chat switch. Pressed, the next chat starts incognito. */
export function IncognitoToggle({ pressed, onChange, disabled, describedBy }: {
  pressed: boolean;
  onChange: (pressed: boolean) => void;
  disabled?: boolean;
  describedBy?: string;
}) {
  return <Tip label={INCOGNITO_DESCRIPTION}>
    <Button
      variant="chip"
      size="2xs"
      aria-pressed={pressed}
      aria-describedby={describedBy}
      disabled={disabled}
      data-incognito-toggle=""
      onClick={() => onChange(!pressed)}
    >
      <VenetianMask className="size-3" strokeWidth={1.75} aria-hidden="true" />Incognito
    </Button>
  </Tip>;
}

/** The mark an incognito chat carries in its toolbar and in the sidebar. */
export function IncognitoBadge() {
  return <Badge variant="muted" size="sm" data-incognito-badge="">
    <VenetianMask className="size-3" strokeWidth={1.75} aria-hidden="true" />Incognito
  </Badge>;
}

/** Above an incognito chat's transcript: what is kept, and the way to end it. */
export function IncognitoNotice({ harness, onEnd, busy }: {
  harness: string;
  onEnd: () => void;
  busy?: boolean;
}) {
  const name = harnessLabel(harness);
  return <div role="note" data-incognito-notice="" className="mx-auto mb-3 flex w-full max-w-3xl items-start gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-caption text-muted-foreground">
    <VenetianMask className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
    <p className="min-w-0 flex-1">
      Incognito chat. Bridge erases it when you end it or quit Bridge.{" "}
      {harnessKeepsNothing(harness)
        ? `${name} runs with no saved session either.`
        : `${name} has no keep-nothing mode, so it may keep its own transcript.`}
    </p>
    <Button variant="outline" size="xs" onClick={onEnd} disabled={busy}>End chat</Button>
  </div>;
}
