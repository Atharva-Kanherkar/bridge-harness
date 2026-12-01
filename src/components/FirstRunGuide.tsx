import type { ReactNode } from "react";
import { Circle, CircleAlert, CircleCheck, Plus } from "lucide-react";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FirstRunProgress } from "../firstRun";

/**
 * The first-run guide on the new-chat screen: add a Git project, describe a
 * first task, review the changes. Every tick comes from `progress`, which is
 * read from what Bridge records; nothing here ticks a step.
 */
export function FirstRunGuide({ progress, plainFolder, worktree, showAddProject, canUseExample, onAddProject, onChooseAnotherFolder, onUseExample, onOpenChat, onDismiss, onClose }: {
  progress: FirstRunProgress;
  /** The selected folder, when it is not a Git repository. */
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
  if (step === "done") {
    return <section aria-label="Get started" data-first-run-guide="done" className="mb-4 rounded-xl border border-border bg-card px-4 py-3">
      <div className="flex min-w-0 items-start gap-2.5">
        <CircleCheck size={15} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h2 className="text-ui font-medium text-foreground">Your first changes are ready to review</h2>
          <p className="text-caption text-muted-foreground">Open the chat and press Review under the turn that changed files.</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="outline" size="xs" onClick={onOpenChat}>Open chat</Button>
          <Button variant="quiet" size="xs" onClick={onClose}>Close</Button>
        </div>
      </div>
    </section>;
  }

  const taskDetail = step === "project"
    ? "Then describe a task in the composer below."
    : step === "task"
      ? worktree === undefined ? "Write it below, then send."
        : worktree ? "It runs in its own worktree, a separate checkout of your repository. Your own checkout is not touched."
          : "Work mode is set to Work on branch, so this chat runs in your own checkout."
      : chatInWorktree ? "Your first chat runs in its own worktree, a separate checkout of your repository."
        : "Your first chat runs in your own checkout.";

  return <section aria-label="Get started" data-first-run-guide={step} className="mb-4 rounded-xl border border-border bg-card px-4 py-3">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-ui font-medium text-foreground">Get started</h2>
      <Button variant="quiet" size="xs" onClick={onDismiss}>Dismiss</Button>
    </div>
    <ol className="mt-1.5 flex flex-col gap-2">
      <GuideStep
        id="project"
        done={step !== "project"}
        current={step === "project"}
        title="Add a Git project"
        detail={step === "project" ? "A project comes first. Choose a folder that is a Git repository." : project ? `Added ${project.title}.` : null}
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
      <AlertDescription>{`${plainFolder} is not a Git repository. Bridge opened it, but an isolated worktree needs a Git repository.`}</AlertDescription>
      <AlertAction><Button variant="outline" size="xs" onClick={onChooseAnotherFolder}>Choose another folder</Button></AlertAction>
    </Alert>}
  </section>;
}

function GuideStep({ id, done, current, title, detail, action }: { id: string; done: boolean; current: boolean; title: string; detail: string | null; action?: ReactNode }) {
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
