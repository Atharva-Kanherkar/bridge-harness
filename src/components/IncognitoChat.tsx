import { EyeOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { harnessLabel } from "../utils";

const KEEPS_NOTHING = new Set(["claude", "codex", "opencode", "pi"]);

export function harnessKeepsNothing(harness: string): boolean {
  return KEEPS_NOTHING.has(harness);
}

export function IncognitoBadge() {
  return <Badge variant="muted" size="sm" data-incognito-badge="">
    <EyeOff className="size-3" strokeWidth={1.75} aria-hidden="true" />Incognito
  </Badge>;
}

function harnessKeepsLine(harness: string): string {
  const name = harnessLabel(harness);
  return harnessKeepsNothing(harness)
    ? `${name} saves no session.`
    : `${name} may save a transcript.`;
}

export function IncognitoIntro({ harness, onLeave, disabled }: {
  harness: string;
  onLeave: () => void;
  disabled?: boolean;
}) {
  return <div data-incognito-intro="" className="mb-7 flex flex-col items-center gap-3 text-center">
    <span className="flex size-10 items-center justify-center rounded-full border border-border bg-muted/40 text-foreground">
      <EyeOff className="size-5" strokeWidth={1.6} aria-hidden="true" />
    </span>
    <h1 className="text-balance font-display text-2xl font-medium leading-tight tracking-tight text-foreground sm:text-3xl">Incognito chat</h1>
    <p className="max-w-md text-balance text-ui text-muted-foreground">
      Bridge deletes this chat when you end it or quit the app. It stays out of search and memory. {harnessKeepsLine(harness)}
    </p>
    <Button variant="outline" size="xs" onClick={onLeave} disabled={disabled}>Leave incognito</Button>
  </div>;
}

export function IncognitoNotice({ harness, onEnd, busy }: {
  harness: string;
  onEnd: () => void;
  busy?: boolean;
}) {
  return <div role="note" data-incognito-notice="" className="mx-auto mb-3 flex w-full max-w-3xl items-start gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-caption text-muted-foreground">
    <EyeOff className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
    <p className="min-w-0 flex-1">
      Bridge deletes this chat when you end it or quit.{" "}
      {harnessKeepsLine(harness)}
    </p>
    <Button variant="outline" size="xs" onClick={onEnd} disabled={busy}>End chat</Button>
  </div>;
}
