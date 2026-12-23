// The way back, and the way to keep it, while a theme is being tried on: what
// started it may be far up in a chat or on another screen.
import { useState } from "react";
import { Undo2 } from "lucide-react";
import { trials, useTrial, type Trial } from "../../themes/trying";
import { Button } from "@/components/ui/button";

export function TrialBar() {
  const trial = useTrial();
  return trial && <Bar key={trial.card} trial={trial} />;
}

function Bar({ trial }: { trial: Trial }) {
  const [keeping, setKeeping] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const keep = async () => {
    setKeeping(true);
    setProblem(await trials.keep());
    setKeeping(false);
  };
  return <div role="status" data-trial-bar="" className="fixed top-1 left-1/2 z-40 max-w-[min(30rem,calc(100vw-2rem))] -translate-x-1/2 rounded-panel border border-border bg-popover py-1.5 pr-1.5 pl-3 text-popover-foreground shadow-lg">
    <div className="flex items-center gap-1.5">
      <span className="mr-1.5 min-w-0 truncate text-meta">Trying {trial.theme.name}</span>
      <Button variant="ghost" size="compact" disabled={keeping} onClick={trials.stop}><Undo2 aria-hidden="true" />Put back</Button>
      {trial.keep && <Button size="compact" loading={keeping} disabled={keeping} onClick={() => void keep()}>Keep it</Button>}
    </div>
    {problem && <p role="alert" className="py-1 pr-2 text-meta text-destructive">{problem}</p>}
  </div>;
}
