import { Fragment, useState, type FormEvent, type ReactNode } from "react";
import { CircleAlert, CircleCheck, CircleX, GitPullRequestArrow, Globe, KeyRound, Square, Trash2 } from "lucide-react";
import { AppScreen } from "../AppScreen";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ListRow } from "@/components/ui/list-row";
import { MoreMenu } from "@/components/ui/more-menu";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonDot, SkeletonRows } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { isBusy, type CloudEvent, type CloudProject, type CloudRequest } from "../../cloudProjects";
import { Activity } from "./Activity";
import { KeysDialog, RemoveDialog, SitesDialog } from "./ProjectDialogs";
import { Needs } from "./Needs";

export interface ProjectActions {
  signIn: (code?: string) => Promise<boolean>;
  setKeys: (values: Record<string, string | null>) => Promise<boolean>;
  answer: (requests: readonly CloudRequest[], text: string | null) => Promise<boolean>;
  setSites: (sites: string[]) => Promise<boolean>;
  startTask: (text: string) => Promise<boolean>;
  tell: (text: string) => Promise<boolean>;
  stop: () => Promise<boolean>;
  retry: () => Promise<boolean>;
  remove: () => Promise<boolean>;
}

const HEADING: Readonly<Record<CloudProject["phase"], { title: string; description: string }>> = {
  preparing: { title: "Getting a computer ready", description: "About two minutes. You sign in to Claude next." },
  signin: { title: "Sign in to Claude", description: "The agent works on your own Claude plan. The sign-in stays on this project's computer." },
  setup: { title: "The agent is setting up the project", description: "It asks here when it needs a key or a website. You can leave this page." },
  waiting: { title: "The agent needs you", description: "It carries on by itself once everything below is answered." },
  checking: { title: "Checking the setup", description: "Bridge follows the agent's steps on an empty computer, to prove they work without it." },
  ready: { title: "Ready for work", description: "Say what to change. The agent tests it and opens a pull request." },
  working: { title: "The agent is working", description: "It opens a pull request when it is done. You can leave this page." },
  stopped: { title: "Stopped", description: "Try again, or tell the agent how to go on." },
};

export function ProjectPage({ name, project, events, error, onBack, onOpenUrl, actions }: {
  name: string;
  /** Null until the first answer. */
  project: CloudProject | null;
  events: readonly CloudEvent[];
  error?: string;
  onBack: () => void;
  onOpenUrl: (url: string) => void;
  actions: ProjectActions;
}) {
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<"keys" | "sites" | "remove" | null>(null);
  const crumbs = [{ label: "All projects", onClick: onBack }, { label: name }];
  async function run(action: Promise<boolean>): Promise<boolean> {
    setBusy(true);
    try { return await action; } finally { setBusy(false); }
  }
  const alert = error && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{error}</AlertTitle></Alert>;
  if (!project) return <AppScreen app="cloud" crumbs={crumbs}>{alert || <SkeletonRows label="Loading the project" rows={4} lead="icon" />}</AppScreen>;

  const { phase } = project;
  const { title, description } = HEADING[phase];
  const toolbar = <>
    {(isBusy(phase) || phase === "waiting") && <Button variant="outline" disabled={busy} onClick={() => void run(actions.stop())}><Square aria-hidden="true" />Stop</Button>}
    <MoreMenu label={`More for ${name}`} actions={[
      { label: "Keys", icon: KeyRound, onSelect: () => setDialog("keys") },
      { label: "Websites", icon: Globe, onSelect: () => setDialog("sites") },
      { label: "Remove project", icon: Trash2, destructive: true, onSelect: () => setDialog("remove") },
    ]} />
  </>;

  return <AppScreen app="cloud" crumbs={crumbs} actions={toolbar}>
    {alert}
    <ScreenHeading title={title} description={project.problem ?? description}
      action={phase === "stopped" && <Button disabled={busy} onClick={() => void run(actions.retry())}>Try again</Button>} />
    <div className="space-y-9">
      {phase === "signin" && <ClaudeSignIn link={project.claudeLink} busy={busy} onOpenUrl={onOpenUrl} onSignIn={code => run(actions.signIn(code))} />}
      {project.requests.length > 0 && <Needs requests={project.requests} busy={busy} onKeys={values => run(actions.setKeys(values))} onAnswer={(requests, text) => void run(actions.answer(requests, text))} />}
      {phase === "ready" && <Say label="Task" placeholder="What should the agent change or fix?" send="Start" busy={busy} onSend={text => run(actions.startTask(text))} />}
      {(phase === "setup" || phase === "working" || phase === "stopped") && <Say label="Message to the agent" placeholder="Tell the agent something" send="Send" quiet busy={busy} onSend={text => run(actions.tell(text))} />}
      {project.runs.length > 0 && <Tasks project={project} busy={busy} onOpenUrl={onOpenUrl} onFollowUp={text => run(actions.tell(text))} />}
      {(phase === "checking" || (project.setUp && project.steps.length > 0)) && <Setup project={project} />}
      <Activity events={events} onOpenUrl={onOpenUrl} />
    </div>
    <KeysDialog open={dialog === "keys"} keys={project.keys} busy={busy} onClose={() => setDialog(null)} onSave={values => run(actions.setKeys(values))} />
    <SitesDialog open={dialog === "sites"} sites={project.sites} busy={busy} onClose={() => setDialog(null)} onSave={sites => run(actions.setSites(sites))} />
    <RemoveDialog open={dialog === "remove"} name={name} busy={busy} onClose={() => setDialog(null)} onRemove={() => void run(actions.remove())} />
  </AppScreen>;
}

function ClaudeSignIn({ link, busy, onOpenUrl, onSignIn }: { link: string | null; busy: boolean; onOpenUrl: (url: string) => void; onSignIn: (code?: string) => Promise<boolean> }) {
  const [code, setCode] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (code.trim()) { await onSignIn(code); setCode(""); }
  }
  return <form aria-label="Sign in to Claude" className="max-w-lg space-y-3" onSubmit={event => void submit(event)}>
    <p className="text-ui leading-relaxed text-foreground/70">Open the page, approve, and paste the code it shows.</p>
    <div className="flex flex-wrap gap-1.5">
      <Button variant={code ? "outline" : "default"} disabled={!link || busy} onClick={() => link && onOpenUrl(link)}>Open Claude</Button>
      <Button variant="ghost" disabled={busy} onClick={() => void onSignIn()}>New link</Button>
    </div>
    <div className="flex gap-1.5">
      <Input value={code} onChange={event => setCode(event.currentTarget.value)} aria-label="Code from Claude" placeholder="Code from Claude" autoComplete="off" spellCheck={false} mono />
      <Button type="submit" loading={busy} disabled={busy || !code.trim()}>Continue</Button>
    </div>
  </form>;
}

/** A box to write to the agent. It keeps the words when they could not be sent. */
function Say({ label, placeholder, send, quiet = false, busy, onSend }: { label: string; placeholder: string; send: string; quiet?: boolean; busy: boolean; onSend: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (text.trim() && !busy && await onSend(text)) setText("");
  }
  return <form aria-label={label} className="flex flex-col items-end gap-2" onSubmit={event => void submit(event)}>
    <Textarea value={text} onChange={event => setText(event.target.value)} aria-label={label} placeholder={placeholder} />
    <Button type="submit" variant={quiet ? "outline" : "default"} disabled={busy || !text.trim()}>{send}</Button>
  </form>;
}

const RUN_ICON = { working: undefined, done: CircleCheck, stopped: CircleX };
const RUN_STATE = { working: "Working", done: "Done", stopped: "Stopped" };

function Tasks({ project, busy, onOpenUrl, onFollowUp }: { project: CloudProject; busy: boolean; onOpenUrl: (url: string) => void; onFollowUp: (text: string) => Promise<boolean> }) {
  return <section aria-label="Tasks">
    <SectionHeading title="Tasks" count={project.runs.length} />
    {project.runs.map((run, index) => <Fragment key={run.id}><ListRow icon={run.pr ? GitPullRequestArrow : RUN_ICON[run.state]} lead={run.state === "working" ? <SkeletonDot /> : undefined} title={run.text}
      description={run.state !== "working" && run.outcome ? <p className="line-clamp-6 whitespace-pre-wrap">{run.outcome}</p> : RUN_STATE[run.state]}
      end={run.pr && <Button variant="outline" onClick={() => run.pr && onOpenUrl(run.pr.url)}>Open #{run.pr.number}</Button>} rule={index === 0 && project.phase === "ready" ? "none" : undefined} />
      {index === 0 && project.phase === "ready" && <Say label="Follow up on the last task" placeholder="Ask for a change to this result" send="Send" quiet busy={busy} onSend={onFollowUp} />}
    </Fragment>)}
  </section>;
}

const PART: Readonly<Record<string, string>> = { install: "Install", services: "Start", tests: "Test", proof: "Use the app" };

function Setup({ project }: { project: CloudProject }) {
  const { setUp, steps } = project;
  const rows: ReactNode[] = steps.map((step, index) => <ListRow key={index} title={<span className="font-mono text-meta">{step.name.split("\n")[0]}</span>}
    icon={step.running ? undefined : step.code === 0 ? CircleCheck : CircleX} lead={step.running ? <SkeletonDot /> : undefined} tone={step.code ? "danger" : "default"}
    description={PART[step.part] ?? step.part} end={step.seconds === null ? null : `${Math.round(step.seconds)} s`} />);
  return <section aria-label="Setup">
    <SectionHeading title="Setup" count={steps.length || undefined} description={setUp?.summary} ruled={rows.length > 0} />
    {rows}
    {setUp && setUp.skipped.length > 0 && <div className="mt-6">
      <SectionHeading title="Not working here" count={setUp.skipped.length} />
      {setUp.skipped.map(skip => <ListRow key={skip.what} title={skip.what} description={skip.why} />)}
    </div>}
  </section>;
}
