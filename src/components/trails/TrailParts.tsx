import type { CSSProperties, ReactNode } from "react";
import { CircleDot, FileText, GitPullRequest, ListChecks, MessagesSquare, Send, Trash2, type LucideIcon } from "lucide-react";
import type { TrailEventKind, TrailState } from "@/protocol/generated/protocol";
import { TRAIL_STAGES, TRAIL_STATE_LABEL, stageLabel } from "@/trails";
import { clsx as cn } from "clsx";
import { useLook } from "@/components/ui/look";

export const KIND_LABEL: Record<TrailEventKind, string> = {
  issue: "Issue",
  note: "Note",
  chat: "Chat",
  pullRequest: "Pull request",
  checks: "Checks",
  message: "Message",
  removed: "Removed",
};

export const KIND_ICON: Record<TrailEventKind, LucideIcon> = {
  issue: CircleDot,
  note: FileText,
  chat: MessagesSquare,
  pullRequest: GitPullRequest,
  checks: ListChecks,
  message: Send,
  removed: Trash2,
};

export const STAGE_ICON: readonly LucideIcon[] = [FileText, MessagesSquare, GitPullRequest];

export const TONE_INK = { plain: "text-muted-foreground", success: "text-success", warning: "text-warning", danger: "text-destructive" } as const;

export function StageBar({ stage, state, className }: { stage: number; state: TrailState; className?: string }) {
  const app = useLook() === "app";
  return (
    <span className={cn("flex items-center gap-1", className)} role="img" aria-label={`Stage: ${stageLabel(stage)}`}>
      {TRAIL_STAGES.map((name, index) => {
        const reached = index < stage;
        const current = index === stage - 1;
        return (
          <span
            key={name}
            className={app ? cn("h-1 w-5 rounded-full", reached ? "bg-foreground/80" : "bg-foreground/12") : cn(
              "h-1.5 w-5 rounded-full",
              current && state === "needsYou" ? "bg-warning" : state === "shipped" && reached ? "bg-success" : reached ? "bg-foreground/60" : "bg-muted",
            )}
          />
        );
      })}
    </span>
  );
}

export const STATE_INK: Record<TrailState, string> = {
  needsYou: "text-warning",
  inProgress: "text-muted-foreground",
  shipped: "text-success",
};

export function StateWord({ state, className }: { state: TrailState; className?: string }) {
  return <span className={cn("text-caption font-medium", STATE_INK[state], className)}>{TRAIL_STATE_LABEL[state]}</span>;
}

export function RailSection({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-foreground/8 pb-5 last:border-0">
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 className="text-ui font-semibold text-foreground">{title}</h2>
        {aside && <span className="shrink-0 text-meta text-foreground/65 tabular-nums">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

export function riseDelay(index: number): CSSProperties {
  return { "--trail-rise-delay": `${Math.min(index, 12) * 32}ms` } as CSSProperties;
}
