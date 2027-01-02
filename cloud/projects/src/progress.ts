import { COMPUTER_PARTS, isOver, type SetupProgress, type SetupStep } from "../../../shared/cloud-projects/setup-progress";

/** What happened in a setup. `step` begins one, and `words` say what it does right now. */
export type Change = Partial<Pick<SetupProgress, "state" | "needs" | "signIn" | "specs" | "script">> & { step?: SetupStep; words?: string };

export const begin = (repo: string, at: number): SetupProgress =>
  ({ repo, began: at, state: "working", at, now: "computer", steps: { computer: { ms: 0, words: COMPUTER_PARTS[0] } }, needs: [], signIn: null });

/** The setup after `change`, or the same object when that says nothing new. A setup that is over stays as it is. */
export function moved(progress: SetupProgress, { step, words, ...rest }: Change, at: number): SetupProgress {
  if (isOver(progress)) return progress;
  const now = step ?? progress.now;
  const begun = progress.steps[now];
  const next = { ...progress, ...rest, now };
  const said = words ?? begun?.words ?? "";
  const still = begun && begun.words === said && JSON.stringify(next) === JSON.stringify(progress);
  if (still) return progress;
  const steps = { ...progress.steps };
  const running = steps[progress.now];
  if (running && progress.state === "working") steps[progress.now] = { ...running, ms: running.ms + Math.max(0, at - progress.at) };
  steps[now] = { ms: steps[now]?.ms ?? 0, words: said };
  return { ...next, steps, at };
}
