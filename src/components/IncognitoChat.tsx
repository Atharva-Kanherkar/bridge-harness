import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { HatGlasses } from "./hatGlassesIcon";
import { INCOGNITO_TEXT, harnessKeepsLine, harnessKeepsNothing } from "../incognito";

export { harnessKeepsNothing };

/** The mark an incognito chat carries in its toolbar and in the sidebar. */
export function IncognitoBadge() {
  return <Badge variant="muted" size="sm" data-incognito-badge="">
    <HatGlasses className="size-3.5" strokeWidth={1.75} aria-hidden="true" />Incognito
  </Badge>;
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
      <HatGlasses className="size-5" strokeWidth={1.6} aria-hidden="true" />
    </span>
    <h1 className="text-balance font-display text-2xl font-medium leading-tight tracking-tight text-foreground sm:text-3xl">{INCOGNITO_TEXT.title}</h1>
    <p className="max-w-md text-balance text-ui text-muted-foreground">
      {INCOGNITO_TEXT.intro} {harnessKeepsLine(harness)}
    </p>
    <Button variant="outline" onClick={onLeave} disabled={disabled}>{INCOGNITO_TEXT.leave}</Button>
  </div>;
}

/** Above an incognito chat's transcript: what is kept, and the way to end it. */
export function IncognitoNotice({ harness, onEnd, busy }: {
  harness: string;
  onEnd: () => void;
  busy?: boolean;
}) {
  return <div role="note" data-own-look="" data-incognito-notice="" className="mx-auto mb-3 flex w-full max-w-3xl items-start gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-caption text-muted-foreground">
    <HatGlasses className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
    <p className="min-w-0 flex-1">
      {INCOGNITO_TEXT.notice}{" "}
      {harnessKeepsLine(harness)}
    </p>
    <Button variant="outline" onClick={onEnd} disabled={busy}>{INCOGNITO_TEXT.end}</Button>
  </div>;
}
