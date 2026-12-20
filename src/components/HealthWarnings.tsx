import { ChevronDown, TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { HealthWarning } from "../types";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export const DISMISSED_WARNINGS_KEY = "bridge.health.dismissedWarnings";

export function readDismissedWarnings(): Set<string> {
  if (typeof localStorage === "undefined") return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(localStorage.getItem(DISMISSED_WARNINGS_KEY) ?? "[]");
  } catch {
    return new Set();
  }
  return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
}

export function writeDismissedWarnings(ids: Set<string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(DISMISSED_WARNINGS_KEY, JSON.stringify([...ids]));
  } catch {
  }
}

export function HealthWarnings({ warnings, className, glass = true }: { warnings: HealthWarning[]; className?: string; glass?: boolean }) {
  const [dismissed, setDismissed] = useState(readDismissedWarnings);
  const [open, setOpen] = useState<string | null>(null);
  const dismiss = (id: string) => setDismissed(previous => {
    const next = new Set(previous).add(id);
    writeDismissedWarnings(next);
    return next;
  });

  const visible = warnings.filter(warning => !dismissed.has(warning.id));
  if (visible.length === 0) return null;
  return <>{visible.map(warning => {
    const expanded = open === warning.id;
    const detailId = `health-warning-${warning.id}`;
    return <Alert key={warning.id} variant="warning" glass={glass} size="sm" className={className}>
      <TriangleAlert size={16} aria-hidden="true" />
      <AlertTitle><span className="block truncate">{warning.title}</span></AlertTitle>
      {expanded && <AlertDescription id={detailId}>
        <p>{warning.detail}</p>
        {warning.paths.length > 0 && <ul className="max-h-32 space-y-0.5 overflow-y-auto">
          {warning.paths.map(path => <Tip key={path} label={path}><li className="truncate font-mono text-caption">{path}</li></Tip>)}
        </ul>}
      </AlertDescription>}
      <AlertAction className="sm:-my-1 sm:self-start">
        <Button type="button" size="xs" variant="quiet" aria-expanded={expanded} aria-controls={expanded ? detailId : undefined} onClick={() => setOpen(expanded ? null : warning.id)}>
          {expanded ? "Hide" : warning.paths.length > 0 ? `${warning.paths.length} ${warning.paths.length === 1 ? "folder" : "folders"}` : "Details"}
          <ChevronDown size={12} aria-hidden="true" className={cn("transition-transform", expanded && "rotate-180")} />
        </Button>
        <Button type="button" size="icon-xs" variant="quiet" aria-label="Dismiss warning" onClick={() => dismiss(warning.id)}><X size={14} aria-hidden="true" /></Button>
      </AlertAction>
    </Alert>;
  })}</>;
}
