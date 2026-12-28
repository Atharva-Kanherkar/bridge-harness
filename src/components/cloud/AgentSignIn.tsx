import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { bridgeApi } from "../../api";
import { cloudProjects } from "../../cloudProjects";
import { friendlyError } from "../../errors";
import { openInSystemBrowser } from "../../externalLinks";
import { CLOUD_AGENTS, type AgentId, type SignInWay } from "../../../shared/cloud-projects/agents";
import { LabelledField, Select, TextArea } from "../settings/kit";
import { useAction } from "./useAction";

const LOOK_MS = 1_500;
type Kind = "plan" | "key" | "company";
const KINDS: Record<Kind, string> = { plan: "My plan", key: "API key", company: "Company account" };

/** Signs one agent in for the cloud: with the plan the person pays for, an API key, or their company's provider. */
export function AgentSignIn({ agent, onSignedIn }: { agent: AgentId; onSignedIn: () => void }) {
  const { plan, key, company } = CLOUD_AGENTS[agent];
  const kinds = (Object.keys(KINDS) as Kind[]).filter(kind => kind === "plan" ? plan : Object.keys(kind === "key" ? key : company).length > 0);
  const [kind, setKind] = useState<Kind>(kinds[0]);
  return <div className="space-y-4">
    {kinds.length > 1 && <Segmented label="How to sign in" className="w-fit" value={kind} onChange={setKind} options={kinds.map(value => ({ value, label: KINDS[value] }))} />}
    {kind === "plan" ? <PlanSignIn agent={agent} plan={plan ?? ""} onSignedIn={onSignedIn} />
      : <ValueSignIn key={kind} agent={agent} ways={kind === "key" ? key : company} onSignedIn={onSignedIn} />}
  </div>;
}

/** The agent's own program on this computer does it, in the person's browser. */
function PlanSignIn({ agent, plan, onSignedIn }: { agent: AgentId; plan: string; onSignedIn: () => void }) {
  const { name } = CLOUD_AGENTS[agent];
  const [state, setState] = useState<{ waiting: boolean; problem?: string }>({ waiting: false });
  const take = (answer: Awaited<ReturnType<typeof bridgeApi.signInCloudAgent>>) => {
    if (answer.state === "done") onSignedIn();
    else setState({ waiting: answer.state === "waiting", problem: answer.problem ?? undefined });
  };
  const fail = (cause: unknown) => setState({ waiting: false, problem: friendlyError(cause, "The sign-in did not start. Try again.") });
  const start = () => bridgeApi.signInCloudAgent(agent, true).then(take, fail);
  useEffect(() => {
    if (!state.waiting) return;
    const timer = setTimeout(() => void bridgeApi.signInCloudAgent(agent, false).then(take, fail), LOOK_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- every answer makes a new state, which asks again
  }, [state, agent]);
  return <div className="space-y-3">
    <p className="text-meta leading-relaxed text-foreground/65">{plan}. Your browser opens, you approve, and that is all. {name} on this Mac keeps its own sign-in.</p>
    {state.problem && <p role="alert" className="text-meta text-destructive">{state.problem}</p>}
    <div className="flex flex-wrap items-center gap-3">
      <Button variant={state.waiting ? "outline" : "default"} onClick={() => void start()}>{state.waiting ? "Open the page again" : `Sign in to ${name}`}</Button>
      {state.waiting && <span role="status" className="text-meta text-foreground/65">Finish in your browser.</span>}
    </div>
  </div>;
}

function ValueSignIn({ agent, ways, onSignedIn }: { agent: AgentId; ways: Record<string, SignInWay>; onSignedIn: () => void }) {
  const [way, setWay] = useState(Object.keys(ways)[0]);
  const [values, setValues] = useState<Record<string, string>>({});
  const { busy, error, act } = useAction(onSignedIn);
  const { about, link, fields } = ways[way];
  const ready = fields.every(({ id, optional }) => optional || values[id]?.trim());
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (ready) void act(async () => { await cloudProjects.signInAgent(agent, way, values); });
  };
  return <form aria-label={`Sign in to ${CLOUD_AGENTS[agent].name}`} className="max-w-md space-y-3" onSubmit={save}>
    {Object.keys(ways).length > 1 && <Select label="Provider" value={way} width="w-full" options={Object.entries(ways).map(([value, { label }]) => ({ value, label }))} onChange={next => { setWay(next); setValues({}); }} />}
    <p className="text-meta leading-relaxed text-foreground/65">{about}{link && <> <Button variant="link" size="inline" onClick={() => void openInSystemBrowser(link)}>Get a key</Button></>}</p>
    {fields.map(({ id, label, example, secret, optional, long }) => {
      const change = (value: string) => setValues(current => ({ ...current, [id]: value }));
      return long ? <TextArea key={id} label={label} placeholder={`${label}: paste the whole file`} rows={4} value={values[id] ?? ""} onChange={change} />
        : <LabelledField key={id} label={label} hint={optional ? "optional" : undefined} placeholder={example} type={secret ? "password" : "text"} value={values[id] ?? ""} onChange={change} />;
    })}
    {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
    <Button type="submit" loading={busy} disabled={busy || !ready}>Save</Button>
    <p className="text-meta text-foreground/65">Stored encrypted. Nobody can read it back.</p>
  </form>;
}
