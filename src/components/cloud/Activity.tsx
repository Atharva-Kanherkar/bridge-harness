import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SectionHeading } from "@/components/ui/app-page";
import { cn } from "@/lib/utils";
import type { CloudEvent } from "../../cloudProjects";

const SHOWN = 40;
const LOOK: Readonly<Record<string, string>> = {
  step: "font-medium text-foreground",
  person: "rounded-control bg-foreground/5 px-3 py-2 text-foreground",
  text: "text-foreground/85",
  tool: "truncate font-mono text-meta text-foreground/65",
};

/** What the agent did and said, newest first, so what matters now is on top. */
export function Activity({ events, onOpenUrl }: { events: readonly CloudEvent[]; onOpenUrl: (url: string) => void }) {
  const [all, setAll] = useState(false);
  if (events.length === 0) return null;
  const newest = [...events].reverse();
  const shown = all ? newest : newest.slice(0, SHOWN);
  return <section aria-label="Activity">
    <SectionHeading title="Activity" ruled />
    <ol className="mt-3 space-y-2">
      {shown.map(event => <li key={event.seq} className={cn("text-ui leading-relaxed whitespace-pre-wrap wrap-anywhere", LOOK[event.kind])}>
        {event.kind === "pr" ? <>Opened <Button variant="link" size="inline" onClick={() => onOpenUrl(event.text)}>{event.text.replace("https://github.com/", "")}</Button></> : event.text}
      </li>)}
    </ol>
    {newest.length > shown.length && <Button variant="ghost" className="mt-3" onClick={() => setAll(true)}>Show {newest.length - shown.length} earlier</Button>}
  </section>;
}
