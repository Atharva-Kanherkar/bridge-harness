import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { GitBranch, Globe, KeyRound, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cloudProjects, parseEnvFile, PHASE_LABEL, type HomeView, type ProjectView } from "../../cloudProjects";
import { friendlyError } from "../../errors";
import { openInSystemBrowser } from "../../externalLinks";
import { needsPerson, ProjectNeeds, useProjectAction } from "../cloud/ProjectNeeds";
import { SettingsBlockRow, SettingsGroup, SettingsPage, SettingsRow, StatusPill, TextButton } from "./kit";

/** A project without a chat yet is ready, and still has its setup before it. */
const state = (phase: ProjectView["phase"], setUp: boolean) => phase === "ready" && !setUp ? "Ready for its first chat, which sets it up" : PHASE_LABEL[phase];

const LOOK_MS = 5_000;
const REPOS_SHOWN = 8;

/** Reads again every few seconds, and at once after a change made here. */
function useWatched<T>(read: () => Promise<T>, problem: string) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string>();
  const changes = useRef(0);
  const look = useCallback(async () => {
    const before = changes.current;
    try {
      const found = await read();
      if (before === changes.current) setValue(found);
      setError(undefined);
    } catch (cause) {
      setError(friendlyError(cause, problem));
    }
  }, [read, problem]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- state is set only from the answer
    void look();
    const timer = setInterval(() => void look(), LOOK_MS);
    return () => clearInterval(timer);
  }, [look]);
  const change = useCallback((next: T) => { changes.current++; setValue(next); }, []);
  return { value, error, look, change };
}

const readHome = () => cloudProjects.home();

/** Everything a cloud chat needs, set once for each project. */
export function CloudPage() {
  const [open, setOpen] = useState<{ id: string; repo: string } | null>(null);
  const { value: home, error, look } = useWatched(readHome, "Couldn't load Bridge Cloud.");
  if (open) return <ProjectSettings key={open.id} id={open.id} repo={open.repo} onBack={() => { setOpen(null); void look(); }} />;

  return <SettingsPage title="Cloud" description="Chats that work on a computer Bridge runs, so this one can sleep. Set a project up once, then choose Cloud under the message box of a new chat.">
    {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
    {!home && !error && <SkeletonRows label="Loading Bridge Cloud" rows={3} lead="icon" trailing />}
    {home && <GitHub home={home} />}
    {home?.github && <Projects home={home} repos={home.github.repos} onOpen={setOpen} />}
  </SettingsPage>;
}

function GitHub({ home: { github, canConnect } }: { home: HomeView }) {
  const [code, setCode] = useState<string>();
  const [error, setError] = useState<string>();
  const connect = () => cloudProjects.connectGitHub(github !== null)
    .then(started => { setCode(started.code); setError(undefined); void openInSystemBrowser(started.url); })
    .catch(cause => setError(friendlyError(cause, "Couldn't open GitHub.")));
  const about = !canConnect && !github ? "GitHub is not set up for Bridge Cloud yet."
    : github ? `Connected as ${github.login}. The agent can only open the repositories you choose.`
    : "Choose the repositories agents may work on. They open pull requests there.";
  return <SettingsGroup label="GitHub" anchor="cloud-github">
    <SettingsRow label={github ? "Repositories" : "Connect GitHub"}
      description={<>{about}{code && <span role="status" className="block">Finish in your browser. The last page shows the code <span className="font-mono text-foreground">{code}</span>.</span>}{error && <span role="alert" className="block text-destructive">{error}</span>}</>}
      control={<Button variant={github || code ? "outline" : "default"} disabled={!github && !canConnect} onClick={() => void connect()}>{github ? "Change" : code ? "Open GitHub again" : "Connect"}</Button>} />
  </SettingsGroup>;
}

function Projects({ home: { projects }, repos, onOpen }: { home: HomeView; repos: NonNullable<HomeView["github"]>["repos"]; onOpen: (project: { id: string; repo: string }) => void }) {
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const known = new Set(projects.map(project => project.repo));
  const found = repos.filter(repo => !known.has(repo.name) && repo.name.toLowerCase().includes(search.trim().toLowerCase()));
  async function add(id: number, repo: string) {
    setBusy(true);
    try { onOpen({ id: (await cloudProjects.create(id)).id, repo }); }
    catch (cause) { setError(friendlyError(cause, "Couldn't add the project.")); setBusy(false); }
  }
  return <>
    {projects.length > 0 && <SettingsGroup label="Projects">
      {projects.map(project => <SettingsRow key={project.id} lead={<GitBranch size={14} aria-hidden="true" />} label={project.repo} openLabel={project.repo} description={PHASE_LABEL[project.phase]}
        adornment={project.needs > 0 && <StatusPill tone="warning">Needs you</StatusPill>} onOpen={() => onOpen(project)} />)}
    </SettingsGroup>}
    <SettingsGroup label="Add a project" note={found.length > REPOS_SHOWN ? `${found.length} repositories` : undefined}>
      <SettingsBlockRow>
        <Input type="search" value={search} onChange={event => setSearch(event.currentTarget.value)} aria-label="Search repositories" placeholder="Search repositories" />
        {error && <p role="alert" className="mt-2 text-meta text-destructive">{error}</p>}
      </SettingsBlockRow>
      {found.slice(0, REPOS_SHOWN).map(repo => <SettingsRow key={repo.id} lead={repo.private ? <Lock size={14} aria-hidden="true" /> : <GitBranch size={14} aria-hidden="true" />} label={repo.name}
        control={<TextButton disabled={busy} ariaLabel={`Add ${repo.name}`} onClick={() => void add(repo.id, repo.name)}>Add</TextButton>} />)}
      {found.length === 0 && <SettingsRow label="No repository matches" />}
    </SettingsGroup>
  </>;
}

function ProjectSettings({ id, repo, onBack }: { id: string; repo: string; onBack: () => void }) {
  const read = useCallback(() => cloudProjects.read(id), [id]);
  const { value: project, error, change } = useWatched(read, "Couldn't reach the project.");
  const [removing, setRemoving] = useState(false);
  return <SettingsPage title={repo} description={project ? state(project.phase, project.setUp !== null) : undefined} breadcrumb={[{ label: "Cloud", onClick: onBack }, { label: repo }]}>
    {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
    {!project && !error && <SkeletonRows label="Loading the project" rows={3} lead="icon" trailing />}
    {project && <>
      <Trouble project={project} onChange={change} />
      {needsPerson(project) && <section aria-label="Needs you"><ProjectNeeds project={project} onChange={change} /></section>}
      <Keys project={project} onChange={change} />
      <Websites project={project} onChange={change} />
      {project.setUp && <SettingsGroup label="Setup" note="Written by the agent">
        <SettingsRow label="The project runs in the cloud" description={project.setUp.summary} />
        {project.setUp.skipped.map(skip => <SettingsRow key={skip.what} label={`Not working there: ${skip.what}`} description={skip.why} />)}
      </SettingsGroup>}
      <SettingsGroup label="Remove">
        <SettingsRow label="Remove this project" description="Deletes its computers, keys and Claude sign-in. The repository and its pull requests stay." control={<Button variant="destructive-ghost" onClick={() => setRemoving(true)}>Remove project</Button>} />
      </SettingsGroup>
    </>}
    <RemoveDialog open={removing} id={id} repo={repo} onClose={() => setRemoving(false)} onRemoved={onBack} />
  </SettingsPage>;
}

interface Part {
  project: ProjectView;
  onChange: (project: ProjectView) => void;
}

function Trouble({ project, onChange }: Part) {
  const { busy, error, act } = useProjectAction(onChange);
  if (!project.problem) return null;
  return <SettingsGroup>
    <SettingsRow label="It stopped" description={<>{project.problem}{error && <span role="alert" className="block text-destructive">{error}</span>}</>}
      control={project.phase === "stopped" && !project.setUp && <Button variant="outline" disabled={busy} onClick={() => void act(() => cloudProjects.retry(project.id))}>Try again</Button>} />
  </SettingsGroup>;
}

function Keys({ project: { id, keys }, onChange }: Part) {
  const { busy, error, act } = useProjectAction(onChange);
  const [text, setText] = useState("");
  const values = parseEnvFile(text);
  const count = Object.keys(values).length;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (count > 0 && await act(() => cloudProjects.setKeys(id, values))) setText("");
  }
  return <SettingsGroup label="Keys" note="Stored encrypted. Nobody can read one back.">
    <SettingsBlockRow label="Add keys" description="Paste a whole .env file, or a line like NAME=value. A name that is already here gets the new value.">
      <form aria-label="Add keys" className="flex flex-col items-end gap-2" onSubmit={event => void save(event)}>
        <Textarea value={text} onChange={event => setText(event.target.value)} aria-label="Keys to add" placeholder="NAME=value" spellCheck={false} autoComplete="off" />
        {error && <p role="alert" className="self-start text-meta text-destructive">{error}</p>}
        <Button type="submit" loading={busy} disabled={busy || count === 0}>{count > 1 ? `Save ${count} keys` : "Save key"}</Button>
      </form>
    </SettingsBlockRow>
    {keys.map(key => <SettingsRow key={key.name} lead={<KeyRound size={14} aria-hidden="true" />} label={<span className="font-mono text-meta">{key.name}</span>}
      control={<TextButton disabled={busy} ariaLabel={`Remove ${key.name}`} onClick={() => void act(() => cloudProjects.setKeys(id, { [key.name]: null }))}>Remove</TextButton>} />)}
  </SettingsGroup>;
}

function Websites({ project: { id, sites }, onChange }: Part) {
  const { busy, error, act } = useProjectAction(onChange);
  const [site, setSite] = useState("");
  async function add(event: FormEvent) {
    event.preventDefault();
    if (site.trim() && await act(() => cloudProjects.setSites(id, [...sites, site.trim()]))) setSite("");
  }
  return <SettingsGroup label="Websites">
    <SettingsBlockRow label="Allow a website" description="The agent's computer can open these, GitHub for reading, and the places packages come from. It asks in the chat when it needs another.">
      <form aria-label="Allow a website" className="flex gap-1.5" onSubmit={event => void add(event)}>
        <Input value={site} onChange={event => setSite(event.currentTarget.value)} aria-label="Website" placeholder="example.com" autoComplete="off" spellCheck={false} />
        <Button type="submit" variant="outline" disabled={busy || !site.trim()}>Allow</Button>
      </form>
      {error && <p role="alert" className="mt-2 text-meta text-destructive">{error}</p>}
    </SettingsBlockRow>
    {sites.map(entry => <SettingsRow key={entry} lead={<Globe size={14} aria-hidden="true" />} label={entry}
      control={<TextButton disabled={busy} ariaLabel={`Remove ${entry}`} onClick={() => void act(() => cloudProjects.setSites(id, sites.filter(other => other !== entry)))}>Remove</TextButton>} />)}
  </SettingsGroup>;
}

function RemoveDialog({ open, id, repo, onClose, onRemoved }: { open: boolean; id: string; repo: string; onClose: () => void; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function remove() {
    setBusy(true);
    try { await cloudProjects.remove(id); onRemoved(); }
    catch (cause) { setError(friendlyError(cause, "Couldn't remove the project.")); setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogPopup>
      <DialogHeader><DialogTitle>Remove {repo}?</DialogTitle><DialogDescription>Its computers, keys and Claude sign-in are deleted, and its cloud chats cannot go on. The repository and its pull requests stay.</DialogDescription></DialogHeader>
      {error && <p role="alert" className="px-6 text-meta text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>Remove</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
