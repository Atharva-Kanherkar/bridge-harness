import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, CircleAlert, CircleCheck, Plus, Sparkles } from "lucide-react";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { FirstRunProgress, FirstRunStep } from "../firstRun";

const STEP_ORDER: readonly FirstRunStep[] = ["project", "task", "review", "done"];

function Name({ children }: { children: string }) {
  return <span className="font-medium text-foreground">{children}</span>;
}

function announcement(from: FirstRunStep, to: FirstRunStep, progress: FirstRunProgress): string {
  const lines: string[] = [];
  const at = STEP_ORDER.indexOf(from);
  const now = STEP_ORDER.indexOf(to);
  if (at < 1 && now >= 1) lines.push(progress.project ? `Step 1 done. Added ${progress.project.title}.` : "Step 1 done.");
  if (at < 2 && now >= 2) lines.push(progress.chatInWorktree ? "Step 2 done. Your first chat runs in its own worktree." : "Step 2 done. Your first chat runs in your own checkout.");
  if (at < 3 && now >= 3) lines.push("Step 3 done. Your first changes are ready to review.");
  return lines.join(" ");
}

export function FirstRunGuide({ progress, plainFolder, worktree, showAddProject, canUseExample, onAddProject, onChooseAnotherFolder, onUseExample, onOpenChat, onDismiss, onClose }: {
  progress: FirstRunProgress;
  plainFolder: string | null;
  worktree: boolean | undefined;
  showAddProject: boolean;
  canUseExample: boolean;
  onAddProject: () => void;
  onChooseAnotherFolder: () => void;
  onUseExample: () => void;
  onOpenChat: () => void;
  onDismiss: () => void;
  onClose: () => void;
}) {
  const { step, project, chatInWorktree } = progress;
  const headingId = useId();

  const [spoken, setSpoken] = useState("");
  const previous = useRef(step);
  useEffect(() => {
    const from = previous.current;
    previous.current = step;
    const move = STEP_ORDER.indexOf(step) - STEP_ORDER.indexOf(from);
    if (move > 0) setSpoken(announcement(from, step, progress));
    else if (move < 0) setSpoken(plainFolder ? `The folder ${plainFolder} is not a Git repository. An isolated worktree needs a Git repository.` : "");
  }, [step, progress, plainFolder]);
  const live = <p aria-live="polite" className="sr-only">{spoken}</p>;

  if (step === "done") {
    return <>
      <Card render={<section aria-labelledby={headingId} data-first-run-guide="done" />} className="mb-4 overflow-hidden p-0">
        <div className="flex min-w-0 items-center gap-3 px-4 py-3.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-success/15 text-success" aria-hidden="true">
            <CircleCheck size={16} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id={headingId} className="text-ui font-medium text-foreground">Your first changes are ready to review</h2>
            <p className="text-caption text-muted-foreground">Open the chat and press Review under the turn that changed files.</p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="quiet" size="xs" onClick={onClose}>Close</Button>
            <Button variant="default" size="xs" onClick={onOpenChat}>Open chat</Button>
          </div>
        </div>
        <Progress value={3} />
      </Card>
      {live}
    </>;
  }

  const doneCount = step === "project" ? 0 : step === "task" ? 1 : 2;

  const taskDetail = step === "project"
    ? "Then describe a task in the composer below."
    : step === "task"
      ? worktree === undefined ? "Write it below, then send."
        : worktree ? "It runs in its own worktree, a separate checkout of your repository, so its edits go there instead of your own checkout."
          : "Work mode is set to Work on branch, so this chat runs in your own checkout."
      : chatInWorktree ? "Your first chat runs in its own worktree, a separate checkout of your repository."
        : "Your first chat runs in your own checkout.";

  return <>
    <Card render={<section aria-labelledby={headingId} data-first-run-guide={step} />} className="mb-4 overflow-hidden p-0">
      <div className="flex items-center justify-between gap-2 px-4 pt-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <h2 id={headingId} className="text-ui font-medium text-foreground">Get started</h2>
          <span className="text-caption tabular-nums text-faint">{doneCount} of 3</span>
        </div>
        <Button variant="quiet" size="xs" onClick={onDismiss}>Dismiss</Button>
      </div>
      <ol className="flex flex-col px-2 pb-2 pt-2">
        <GuideStep
          id="project"
          index={1}
          done={step !== "project"}
          current={step === "project"}
          title="Add a Git project"
          detail={step === "project" ? "A project comes first. Choose a folder that is a Git repository." : project ? <>Added <Name>{project.title}</Name>.</> : null}
          action={step === "project" && showAddProject ? <Button variant="default" size="xs" onClick={onAddProject}><Plus size={12} aria-hidden="true" />Add project</Button> : null}
        />
        <GuideStep
          id="task"
          index={2}
          done={step === "review"}
          current={step === "task"}
          title="Describe a first task"
          detail={taskDetail}
          action={step === "task" && canUseExample ? <Button variant="outline" size="xs" onClick={onUseExample}>Use an example</Button> : null}
        />
        <GuideStep
          id="review"
          index={3}
          last
          done={false}
          current={step === "review"}
          title="Changes ready to review"
          detail="When a turn ends with file changes, its Review button opens them."
        />
      </ol>
      {plainFolder && <Alert variant="warning" className="mx-3 mb-3 w-auto">
        <CircleAlert aria-hidden="true" />
        <AlertDescription><p>The folder <Name>{plainFolder}</Name> is not a Git repository. Bridge opened it, but an isolated worktree needs a Git repository.</p></AlertDescription>
        <AlertAction><Button variant="outline" size="xs" onClick={onChooseAnotherFolder}>Choose another folder</Button></AlertAction>
      </Alert>}
      <Progress value={doneCount} />
    </Card>
    {live}
  </>;
}

function Progress({ value }: { value: number }) {
  return <div className="flex gap-0.5 border-t border-border-card" aria-hidden="true">
    {[0, 1, 2].map(index => <span key={index} className={cn("h-0.5 flex-1 transition-colors duration-300", index < value ? "bg-success" : "bg-transparent")} />)}
  </div>;
}

function GuideStep({ id, index, last, done, current, title, detail, action }: { id: string; index: number; last?: boolean; done: boolean; current: boolean; title: string; detail: ReactNode; action?: ReactNode }) {
  const showDetail = Boolean(detail) && (done || current);
  return <li data-first-run-step={id} data-done={done || undefined} aria-current={current ? "step" : undefined} className={cn("relative flex min-w-0 items-start gap-3 rounded-lg px-2 py-2 transition-colors", current && "bg-muted/60")}>
    {!last && <span aria-hidden="true" className={cn("absolute left-[19px] top-[30px] -bottom-2 w-px", done ? "bg-success/40" : "bg-border")} />}
    <span aria-hidden="true" className={cn(
      "relative z-10 mt-px flex size-[22px] shrink-0 items-center justify-center rounded-full text-micro font-medium tabular-nums",
      done ? "bg-success text-background"
        : current ? "bg-foreground text-background"
          : "border border-border bg-card text-faint",
    )}>
      {done ? <Check size={12} strokeWidth={3} /> : index}
    </span>
    <div className="min-w-0 flex-1 pt-0.5">
      <p className={cn("text-ui leading-tight", current ? "font-medium text-foreground" : done ? "text-muted-foreground" : "text-faint")}>
        {title}{done && <span className="sr-only">, done</span>}
      </p>
      {showDetail && <p className="mt-0.5 text-caption text-muted-foreground">{detail}</p>}
    </div>
    {action && <div className="shrink-0 self-center">{action}</div>}
  </li>;
}
