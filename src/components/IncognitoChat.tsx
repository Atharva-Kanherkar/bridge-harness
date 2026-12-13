import { VenetianMask } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { harnessLabel } from "../utils";

/** Harnesses Bridge launches in their own keep-nothing mode. Any other harness
 *  may still keep its own transcript of the chat. */
const KEEPS_NOTHING = new Set(["claude", "codex", "opencode", "pi"]);

export function harnessKeepsNothing(harness: string): boolean {
  return KEEPS_NOTHING.has(harness);
}

/** The mark an incognito chat carries in its toolbar and in the sidebar. */
export function IncognitoBadge() {
  return <Badge variant="muted" size="sm" data-incognito-badge="">
    <VenetianMask className="size-3" strokeWidth={1.75} aria-hidden="true" />Incognito
  </Badge>;
}

/** What the harness itself keeps of an incognito chat. */
function harnessKeepsLine(harness: string): string {
  const name = harnessLabel(harness);
  return harnessKeepsNothing(harness)
    ? `${name} runs with no saved session either.`
    : `${name} has no keep-nothing mode, so it may keep its own transcript.`;
}

/** The new-chat page while an incognito draft is open: what incognito means,
 *  and the way back to an ordinary chat. */
export function IncognitoIntro({ harness, onLeave, disabled }: {
  harness: string;
  onLeave: () => void;
  disabled?: boolean;
}) {
  return <div data-incognito-intro="" className="mb-7 flex flex-col items-center gap-3 text-center">
    <span className="flex size-10 items-center justify-center rounded-full border border-border bg-muted/40 text-foreground">
      <VenetianMask className="size-5" strokeWidth={1.6} aria-hidden="true" />
    </span>
    <h1 className="text-balance font-display text-2xl font-medium leading-tight tracking-tight text-foreground sm:text-3xl">Incognito chat</h1>
    <p className="max-w-md text-balance text-ui text-muted-foreground">
      Bridge erases this chat when you end it or quit Bridge. Search, memory and your other chats never see it. {harnessKeepsLine(harness)}
    </p>
    <Button variant="outline" size="xs" onClick={onLeave} disabled={disabled}>Leave incognito</Button>
  </div>;
}

/** Above an incognito chat's transcript: what is kept, and the way to end it. */
export function IncognitoNotice({ harness, onEnd, busy }: {
  harness: string;
  onEnd: () => void;
  busy?: boolean;
}) {
  return <div role="note" data-incognito-notice="" className="mx-auto mb-3 flex w-full max-w-3xl items-start gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-caption text-muted-foreground">
    <VenetianMask className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
    <p className="min-w-0 flex-1">
      Incognito chat. Bridge erases it when you end it or quit Bridge.{" "}
      {harnessKeepsLine(harness)}
    </p>
    <Button variant="outline" size="xs" onClick={onEnd} disabled={busy}>End chat</Button>
  </div>;
}
