import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { bridgeApi } from "../../api";
import type { HomeView } from "../../cloudProjects";
import { CLOUD_AGENTS, isAgent, type AgentId } from "../../../shared/cloud-projects/agents";
import { HarnessMark } from "../harnessMarks";
import { AgentSignIn } from "./AgentSignIn";

const ALL = Object.keys(CLOUD_AGENTS) as AgentId[];

/** The one-time setup of Bridge Cloud: the agents the person uses, a sign-in for each, and GitHub. */
export function CloudSetup({ home, github, onChange, onDone }: { home: HomeView; github: ReactNode; onChange: () => void; onDone: () => void }) {
  const [chosen, setChosen] = useState<AgentId[] | null>(null);
  const [at, setAt] = useState<"choose" | "github" | AgentId>(Object.keys(home.agents).length > 0 ? "github" : "choose");
  // What runs on this computer is what the person uses.
  useEffect(() => {
    let live = true;
    void bridgeApi.health().then(({ adapters }) => adapters.filter(adapter => adapter.available).map(adapter => adapter.id).filter(isAgent), () => [])
      .then(found => { if (live) setChosen(current => current ?? found); });
    return () => { live = false; };
  }, []);
  const picked = ALL.filter(agent => chosen?.includes(agent));
  const steps = ["choose", ...picked, "github"] as const;
  const next = () => {
    const to = steps.slice(steps.indexOf(at) + 1).find(step => step === "github" ? !home.github : !isAgent(step) || !home.agents[step]);
    if (to) setAt(to); else onDone();
  };

  // A search for the cloud settings lands here.
  return <section aria-label="Set up Bridge Cloud" data-settings-row="cloud-github" className="space-y-5">
    <p className="text-meta text-foreground/65">Step {steps.indexOf(at) + 1} of {steps.length}</p>
    {at === "choose" && <Step title="Which agents do you use?" about="They run in the cloud the way they run here, inside Bridge, with your memory, your taste and your team's rules."
      action={<Button disabled={picked.length === 0} onClick={next}>Continue</Button>}>
      <div className="divide-y divide-foreground/8">
        {ALL.map(agent => <label key={agent} className="flex min-h-14 cursor-pointer items-center gap-3 py-3">
          <Checkbox checked={picked.includes(agent)} aria-label={CLOUD_AGENTS[agent].name} onCheckedChange={on => setChosen(current => on ? [...(current ?? []), agent] : (current ?? []).filter(other => other !== agent))} />
          <HarnessMark harness={agent} size={18} />
          <span className="text-ui font-medium text-foreground">{CLOUD_AGENTS[agent].name}</span>
        </label>)}
      </div>
    </Step>}
    {isAgent(at) && <Step key={at} title={`Sign in to ${CLOUD_AGENTS[at].name}`} about="Once, for all your cloud chats." action={<Button variant="ghost" onClick={next}>Skip for now</Button>}>
      <AgentSignIn agent={at} onSignedIn={() => { onChange(); next(); }} />
    </Step>}
    {at === "github" && <Step title="Connect GitHub" about="Agents work on your code there and answer with pull requests."
      action={<Button variant={home.github ? "default" : "ghost"} onClick={onDone}>{home.github ? "Done" : "Skip for now"}</Button>}>{github}</Step>}
  </section>;
}

function Step({ title, about, action, children }: { title: string; about: string; action: ReactNode; children: ReactNode }) {
  return <div className="space-y-5">
    <div>
      <h3 className="text-base font-medium text-foreground">{title}</h3>
      <p className="mt-1 text-meta leading-relaxed text-foreground/65">{about}</p>
    </div>
    {children}
    <div>{action}</div>
  </div>;
}
