import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Circle, CircleAlert, CircleCheck, Plus } from "lucide-react";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { FirstRunProgress, FirstRunStep } from "../firstRun";

const STEP_ORDER: readonly FirstRunStep[] = ["project", "task", "review", "done"];

/** A folder or project name inside a sentence, set apart the way the headline sets it. */
function Name({ children }: { children: string }) {
  return <span className="font-medium text-foreground">{children}</span>;
}

/** What a screen reader hears when a step ticks. */
function announcement(from: FirstRunStep, to: FirstRunStep, progress: FirstRunProgress): string {
  const lines: string[] = [];
  const at = STEP_ORDER.indexOf(from);
  const now = STEP_ORDER.indexOf(to);
  if (at < 1 && now >= 1) lines.push(progress.project ? `Step 1 done. Added ${progress.project.title}.` : "Step 1 done.");
  if (at < 2 && now >= 2) lines.push(progress.chatInWorktree ? "Step 2 done. Your first chat runs in its own worktree." : "Step 2 done. Your first chat runs in your own checkout.");
  if (at < 3 && now >= 3) lines.push("Step 3 done. Your first changes are ready to review.");
  return lines.join(" ");
}

/**
 * The first-run guide on the new-chat screen: add a Git project, describe a
 * first task, review the changes. Every tick comes from `progress`, which is
 * read from what Bridge records; nothing here ticks a step.
 */
export function FirstRunGuide({ progress, plainFolder, worktree, showAddProject, canUseExample, onAddProject, onChooseAnotherFolder, onUseExample, onOpenChat, onDismiss, onClose }: {
  progress: FirstRunProgress;
  /** The draft's folder, when it is not a Git repository. */
  plainFolder: string | null;
  /** The draft's work mode; undefined while it resolves. */
  worktree: boolean | undefined;
  /** This screen's one "Add project" lives here while there is no folder at all. */
  showAddProject: boolean;
  /** The composer is empty, so the example cannot replace anything. */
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

  // One polite line per tick. A move forward speaks the tick; a move back
  // clears it, or speaks the plain-folder notice that sent the guide back, so
  // the region never holds a tick that is no longer true. The first render
  // says nothing, since the card itself is what is new then.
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
      <Card render={<section aria-labelledby={headingId} data-first-run-guide="done" />} className="mb-4 px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <CircleCheck size={15} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <h2 id={headingId} className="text-ui font-medium text-foreground">Your first changes are ready to review</h2>
            <p className="text-caption text-muted-foreground">Open the chat and press Review under the turn that changed files.</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="outline" size="xs" onClick={onOpenChat}>Open chat</Button>
            <Button variant="quiet" size="xs" onClick={onClose}>Close</Button>
          </div>
        </div>
      </Card>
      {live}
    </>;
  }

  const taskDetail = step === "project"
    ? "Then describe a task in the composer below."
    : step === "task"
      ? worktree === undefined ? "Write it below, then send."
        : worktree ? "It runs in its own worktree, a separate checkout of your repository, so its edits go there instead of your own checkout."
          : "Work mode is set to Work on branch, so this chat runs in your own checkout."
      : chatInWorktree ? "Your first chat runs in its own worktree, a separate checkout of your repository."
        : "Your first chat runs in your own checkout.";

  return <>
    <Card render={<section aria-labelledby={headingId} data-first-run-guide={step} />} className="mb-4 px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-ui font-medium text-foreground">Get started</h2>
        <Button variant="quiet" size="xs" onClick={onDismiss}>Dismiss</Button>
      </div>
      <ol className="mt-1.5 flex flex-col gap-2">
        <GuideStep
          id="project"
          done={step !== "project"}
          current={step === "project"}
          title="Add a Git project"
          detail={step === "project" ? "A project comes first. Choose a folder that is a Git repository." : project ? <>Added <Name>{project.title}</Name>.</> : null}
          action={step === "project" && showAddProject ? <Button variant="outline" size="xs" onClick={onAddProject}><Plus size={12} aria-hidden="true" />Add project</Button> : null}
        />
        <GuideStep
          id="task"
          done={step === "review"}
          current={step === "task"}
          title="Describe a first task"
          detail={taskDetail}
          action={step === "task" && canUseExample ? <Button variant="outline" size="xs" onClick={onUseExample}>Use an example</Button> : null}
        />
        <GuideStep
          id="review"
          done={false}
          current={step === "review"}
          title="Changes ready to review"
          detail="When a turn ends with file changes, its Review button opens them."
        />
      </ol>
      {plainFolder && <Alert variant="warning" className="mt-3">
        <CircleAlert aria-hidden="true" />
        <AlertDescription><p>The folder <Name>{plainFolder}</Name> is not a Git repository. Bridge opened it, but an isolated worktree needs a Git repository.</p></AlertDescription>
        <AlertAction><Button variant="outline" size="xs" onClick={onChooseAnotherFolder}>Choose another folder</Button></AlertAction>
      </Alert>}
    </Card>
    {live}
  </>;
}

function GuideStep({ id, done, current, title, detail, action }: { id: string; done: boolean; current: boolean; title: string; detail: ReactNode; action?: ReactNode }) {
  return <li data-first-run-step={id} data-done={done || undefined} aria-current={current ? "step" : undefined} className="flex min-w-0 items-start gap-2.5">
    {done
      ? <CircleCheck size={15} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
      : <Circle size={15} className={cn("mt-0.5 shrink-0", current ? "text-muted-foreground" : "text-faint")} aria-hidden="true" />}
    <div className="min-w-0 flex-1">
      <p className={cn("text-ui", done || current ? "text-foreground" : "text-muted-foreground")}>
        {title}{done && <span className="sr-only">, done</span>}
      </p>
      {detail && <p className="text-caption text-muted-foreground">{detail}</p>}
    </div>
    {action && <div className="shrink-0">{action}</div>}
  </li>;
}
