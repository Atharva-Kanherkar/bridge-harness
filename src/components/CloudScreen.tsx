import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, GitBranch, Lock, Plus } from "lucide-react";
import { AppScreen } from "./AppScreen";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { SkeletonRows } from "@/components/ui/skeleton";
import { APP_GLYPHS } from "../apps/registry";
import { cloudProjects, isBusy, PHASE_LABEL, type CloudEvent, type CloudProject, type HomeView, type ProjectView } from "../cloudProjects";
import { friendlyError } from "../errors";
import { ProjectPage, type ProjectActions } from "./cloud/ProjectPage";

const BUSY_POLL_MS = 2_000;
const IDLE_POLL_MS = 5_000;
const HOME_POLL_MS = 5_000;
const REPOS_SHOWN = 30;

/** Projects an agent sets up and works on, on computers Bridge runs. */
export function CloudScreen({ onOpenUrl }: { onOpenUrl: (url: string) => void }) {
  const [home, setHome] = useState<HomeView | null>(null);
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<{ id: string; name: string } | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => cloudProjects.home()
    .then(found => { setHome(found); setError(undefined); return found; })
    .catch(cause => { setError(friendlyError(cause, "Couldn't load your cloud projects.")); return null; }), []);
  useEffect(() => {
    if (open) return;
    // oxlint-disable-next-line react/set-state-in-effect -- state is set only from the answer
    void load();
    const timer = setInterval(() => void load(), HOME_POLL_MS);
    return () => clearInterval(timer);
  }, [open, load]);

  if (open) return <OpenProject key={open.id} id={open.id} name={open.name} onOpenUrl={onOpenUrl} onBack={() => setOpen(null)} />;

  const connected = home?.github ?? null;
  const choosing = connected !== null && (adding || home?.projects.length === 0);
  return <AppScreen app="cloud" actions={connected && !choosing && <Button onClick={() => setAdding(true)}><Plus aria-hidden="true" />New project</Button>}>
    {error && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{error}</AlertTitle></Alert>}
    {!home && !error && <SkeletonRows label="Loading cloud projects" rows={4} lead="icon" />}
    {home && !connected && <Connect canConnect={home.canConnect} onOpenUrl={onOpenUrl} />}
    {connected && choosing && <ChooseRepo repos={connected.repos} login={connected.login} onOpenUrl={onOpenUrl}
      onCancel={home?.projects.length ? () => setAdding(false) : undefined}
      onCreated={(id, name) => { setAdding(false); setOpen({ id, name }); }} />}
    {home && home.projects.length > 0 && !choosing && <section aria-label="Cloud projects">
      {home.projects.map(project => <ListRow key={project.id} icon={GitBranch} title={project.repo} description={project.needs > 0 && project.phase !== "signin" ? `Needs ${project.needs} ${project.needs === 1 ? "answer" : "answers"}` : PHASE_LABEL[project.phase]}
        onOpen={() => setOpen({ id: project.id, name: project.repo })} />)}
    </section>}
  </AppScreen>;
}

function useConnect(onOpenUrl: (url: string) => void) {
  const [code, setCode] = useState<string>();
  const [error, setError] = useState<string>();
  const connect = (more: boolean) => cloudProjects.connectGitHub(more)
    .then(started => { setCode(started.code); setError(undefined); onOpenUrl(started.url); })
    .catch(cause => setError(friendlyError(cause, "Couldn't start connecting GitHub.")));
  return { code, error, connect };
}

function Connect({ canConnect, onOpenUrl }: { canConnect: boolean; onOpenUrl: (url: string) => void }) {
  const { code, error, connect } = useConnect(onOpenUrl);
  return <PaneState icon={APP_GLYPHS.cloud} title="Let an agent work in the cloud"
    action={<Button disabled={!canConnect} variant={code ? "outline" : "default"} onClick={() => void connect(false)}>{code ? "Open GitHub again" : "Connect GitHub"}</Button>}>
    {code
      ? <><p>Finish in your browser. The last page shows this code:</p><p className="mt-2 font-mono text-heading text-foreground">{code}</p></>
      : <p>Choose a repository. An agent sets it up on a computer Bridge runs, asks you for the keys it needs, then does the work you give it and opens pull requests.</p>}
    {!canConnect && <p className="mt-2">GitHub is not set up for cloud projects yet.</p>}
    {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
  </PaneState>;
}

function ChooseRepo({ repos, login, onOpenUrl, onCancel, onCreated }: {
  repos: NonNullable<HomeView["github"]>["repos"];
  login: string;
  onOpenUrl: (url: string) => void;
  onCancel?: () => void;
  onCreated: (id: string, name: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { code, error: connectError, connect } = useConnect(onOpenUrl);
  const found = repos.filter(repo => repo.name.toLowerCase().includes(search.trim().toLowerCase()));
  async function choose(id: number, name: string) {
    setBusy(true);
    try { onCreated((await cloudProjects.create(id)).id, name); }
    catch (cause) { setError(friendlyError(cause, "Couldn't start the project.")); setBusy(false); }
  }
  return <section aria-label="Choose a repository">
    <SectionHeading title="Choose a repository" description={`Connected to GitHub as ${login}.`} action={<>
      <Button variant="ghost" onClick={() => void connect(true)}>Add repositories</Button>
      {onCancel && <Button variant="ghost" onClick={onCancel}>Cancel</Button>}
    </>} />
    {code && <p className="mt-2 text-ui text-foreground/70">Finish in your browser. The last page shows the code <span className="font-mono text-foreground">{code}</span>.</p>}
    {(error ?? connectError) && <p role="alert" className="mt-2 text-ui text-destructive">{error ?? connectError}</p>}
    <Input type="search" className="mt-3" value={search} onChange={event => setSearch(event.currentTarget.value)} aria-label="Search repositories" placeholder="Search repositories" />
    <div className="mt-2">
      {found.slice(0, REPOS_SHOWN).map(repo => <ListRow key={repo.id} icon={repo.private ? Lock : GitBranch} title={repo.name}
        end={<Button variant="outline" disabled={busy} aria-label={`Set up ${repo.name}`} onClick={() => void choose(repo.id, repo.name)}>Set up</Button>} />)}
      {found.length === 0 && <p className="py-3 text-ui text-foreground/65">No repository matches.</p>}
      {found.length > REPOS_SHOWN && <p className="py-3 text-meta text-foreground/65">{found.length - REPOS_SHOWN} more. Search to find them.</p>}
    </div>
  </section>;
}

function OpenProject({ id, name, onOpenUrl, onBack }: { id: string; name: string; onOpenUrl: (url: string) => void; onBack: () => void }) {
  const [project, setProject] = useState<CloudProject | null>(null);
  const [events, setEvents] = useState<CloudEvent[]>([]);
  const [readError, setReadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const seq = useRef(0);
  // Counts what the person did, so an answer that was on its way before it is not drawn over the newer one.
  const acted = useRef(0);

  const read = useCallback(async () => {
    const before = acted.current;
    try {
      const view = await cloudProjects.read(id, seq.current);
      const fresh = view.events.filter(event => event.seq > seq.current);
      if (fresh.length > 0) {
        seq.current = fresh.at(-1)?.seq ?? seq.current;
        setEvents(current => [...current, ...fresh]);
      }
      if (before === acted.current) setProject(view.project);
      setReadError(undefined);
      return view.project;
    } catch (cause) {
      setReadError(friendlyError(cause, "Couldn't reach the project."));
      return null;
    }
  }, [id]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let live = true;
    const next = () => void read().then(found => {
      if (live) timer = setTimeout(next, found && isBusy(found.phase) ? BUSY_POLL_MS : IDLE_POLL_MS);
    });
    // oxlint-disable-next-line react/set-state-in-effect -- state is set only from the answer
    next();
    return () => { live = false; clearTimeout(timer); };
  }, [read]);

  async function act(action: () => Promise<ProjectView>): Promise<boolean> {
    acted.current++;
    try {
      const view = await action();
      acted.current++;
      setProject(view.project);
      setActionError(undefined);
      return true;
    } catch (cause) {
      setActionError(friendlyError(cause, "That did not work. Try again."));
      void read();
      return false;
    }
  }
  const actions: ProjectActions = {
    signIn: code => act(() => cloudProjects.signInToClaude(id, code)),
    setKeys: values => act(() => cloudProjects.setKeys(id, values)),
    answer: (requests, text) => act(async () => {
      let view: ProjectView | undefined;
      for (const request of requests) view = await cloudProjects.answer(id, request.id, text);
      return view ?? cloudProjects.read(id, seq.current);
    }),
    setSites: sites => act(() => cloudProjects.setSites(id, sites)),
    startTask: text => act(() => cloudProjects.startTask(id, text)),
    tell: text => act(() => cloudProjects.tell(id, text)),
    stop: () => act(() => cloudProjects.stop(id)),
    retry: () => act(() => cloudProjects.retry(id)),
    remove: async () => {
      try { await cloudProjects.remove(id); onBack(); return true; }
      catch (cause) { setActionError(friendlyError(cause, "Couldn't remove the project.")); return false; }
    },
  };
  return <ProjectPage name={name} project={project} events={events} error={actionError ?? readError} onBack={onBack} onOpenUrl={onOpenUrl} actions={actions} />;
}
