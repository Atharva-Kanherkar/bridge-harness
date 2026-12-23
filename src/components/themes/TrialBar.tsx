// The way back while a theme from a chat is being tried: its card may be far
// up in the conversation.
import { EyeOff } from "lucide-react";
import { trials, useTrial } from "../../themes/trying";
import { Button } from "@/components/ui/button";

export function TrialBar() {
  const trial = useTrial();
  if (!trial) return null;
  return <div role="status" className="fixed top-12 left-1/2 z-40 flex max-w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-panel border border-border bg-popover py-1.5 pr-1.5 pl-3 text-popover-foreground shadow-lg">
    <span className="min-w-0 truncate text-meta">Trying {trial.theme.name}. It is not saved.</span>
    <Button variant="secondary" size="compact" onClick={trials.stop}><EyeOff aria-hidden="true" />Stop trying</Button>
  </div>;
}
