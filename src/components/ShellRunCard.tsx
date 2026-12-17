import { memo, useState } from "react";
import { Square } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { SkeletonDot } from "./ui/skeleton";
import { cn } from "@/lib/utils";
import { shellDuration, shellRunView } from "../transcript/shellRun";
import type { ConversationItem } from "../transcript/item";

const STATE_LABEL = {
  stopped: "Stopped",
  "timed-out": "Timed out after 10 minutes",
} as const;

/**
 * A command the person ran with `!`. It sits on the person's side of the chat,
 * like their messages, and reads like a terminal: the command, then what it
 * printed. The agent sees the output with the next message, not before.
 */
export const ShellRunCard = memo(function ShellRunCard({ item, onStop }: {
  item: ConversationItem;
  /** Stop a running command; without it the card has no Stop. */
  onStop?: (itemId: string) => Promise<unknown> | void;
}) {
  const run = shellRunView(item);
  const [stopping, setStopping] = useState(false);
  const running = run.state === "running";
  const failed = run.state === "failed";
  const ended = run.state === "stopped" || run.state === "timed-out";
  const stop = async () => {
    if (!run.itemId || !onStop) return;
    setStopping(true);
    try { await onStop(run.itemId); } finally { setStopping(false); }
  };
  return <section
    data-shell-run={run.state}
    aria-label={`Shell command: ${run.command}`}
    className="ml-auto w-full max-w-[85%] min-w-0 overflow-hidden rounded-card border border-border bg-card"
  >
    <header className="flex min-w-0 items-center gap-2 px-3 py-2">
      <APP_GLYPHS.terminals aria-hidden className="size-4 shrink-0 text-muted-foreground"/>
      <code className="min-w-0 flex-1 truncate font-mono text-ui text-foreground"><span aria-hidden className="text-muted-foreground">$ </span>{run.command}</code>
      {running ? <>
        <SkeletonDot label="Command running"/>
        {onStop && run.itemId && <Button variant="outline" size="xs" onClick={() => void stop()} disabled={stopping} aria-label="Stop command">
          <Square aria-hidden className="size-3"/>Stop
        </Button>}
      </> : <span className="flex shrink-0 items-center gap-1.5">
        {ended && <Badge variant="muted" data-shell-ended>{STATE_LABEL[run.state as keyof typeof STATE_LABEL]}</Badge>}
        {!ended && run.exitCode !== undefined && <Badge variant={failed ? "error" : "muted"} data-shell-exit={run.exitCode}>exit {run.exitCode}</Badge>}
        {!ended && run.exitCode === undefined && failed && <Badge variant="error">Failed</Badge>}
        {run.durationMs !== undefined && <span className="text-meta text-muted-foreground">{shellDuration(run.durationMs)}</span>}
      </span>}
    </header>
    {run.output.trim() !== "" && <pre
      data-shell-output
      className={cn("max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-border px-3 py-2 font-mono text-caption", failed ? "text-foreground" : "text-muted-foreground")}
    >{run.truncated && <span className="block pb-1 text-muted-foreground">Earlier output was not kept.</span>}{run.output.replace(/\n$/, "")}</pre>}
    {!running && run.output.trim() === "" && <p className="border-t border-border px-3 py-1.5 text-meta text-muted-foreground">No output</p>}
  </section>;
});
