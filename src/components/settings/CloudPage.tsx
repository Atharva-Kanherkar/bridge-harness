import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { GitBranch, Globe, KeyRound, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { CLOUD_AGENTS, type AgentId } from "../../../shared/cloud-projects/agents";
import { cloudProjects, parseEnvFile, setupState, signedInWith, type HomeView, type ProjectView, type Setup } from "../../cloudProjects";
import { friendlyError } from "../../errors";
import { openInSystemBrowser } from "../../externalLinks";
import { AgentSignIn } from "../cloud/AgentSignIn";
import { CloudSetup } from "../cloud/CloudSetup";
import { useAction } from "../cloud/useAction";
import { HarnessMark } from "../harnessMarks";
import { SaveBar, SettingsBlockRow, SettingsGroup, SettingsPage, SettingsRow, TextArea, TextButton } from "./kit";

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
  // Decided once, when the page first knows: the setup goes on to its end although its first steps are done.
  const [inSetup, setInSetup] = useState<boolean>();
  if (home && inSetup === undefined) setInSetup(!home.github || Object.keys(home.agents).length === 0);
  if (open) return <ProjectSettings key={open.id} id={open.id} repo={open.repo} onBack={() => { setOpen(null); void look(); }} />;

  return <SettingsPage title="Cloud" description="Chats that work on a computer Bridge runs, so this one can sleep. Choose Cloud under the message box of a new chat.">
    {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
    {!home && !error && <SkeletonRows label="Loading Bridge Cloud" rows={3} lead="icon" trailing />}
    {home && inSetup && <CloudSetup home={home} github={<GitHubRow home={home} />} onChange={() => void look()} onDone={() => setInSetup(false)} />}
    {home && inSetup === false && <Agents agents={home.agents} onChange={() => void look()} />}
    {home && inSetup === false && <SettingsGroup label="GitHub" anchor="cloud-github"><GitHubRow home={home} /></SettingsGroup>}
    {home?.github && inSetup === false && <Projects home={home} repos={home.github.repos} onOpen={setOpen} />}
  </SettingsPage>;
}

function GitHubRow({ home: { github, canConnect } }: { home: HomeView }) {
  const [code, setCode] = useState<string>();
  const [error, setError] = useState<string>();
  const connect = () => cloudProjects.connectGitHub(github !== null)
    .then(started => { setCode(started.code); setError(undefined); void openInSystemBrowser(started.url); })
    .catch(cause => setError(friendlyError(cause, "Couldn't open GitHub.")));
  const about = !canConnect && !github ? "GitHub is not set up for Bridge Cloud yet."
    : github ? `Connected as ${github.login}. The agent can only open the repositories you choose.`
    : "Choose the ones agents may work on.";
  return <SettingsRow label="Repositories"
      description={<>{about}{code && <span role="status" className="block">Finish in your browser. The last page shows the code <span className="font-mono text-foreground">{code}</span>.</span>}{error && <span role="alert" className="block text-destructive">{error}</span>}</>}
      control={<Button variant={github || code ? "outline" : "default"} disabled={!github && !canConnect} onClick={() => void connect()}>{github ? "Change" : code ? "Open GitHub again" : "Connect"}</Button>} />;
}

function Agents({ agents, onChange }: { agents: HomeView["agents"]; onChange: () => void }) {
  const { busy, error, act } = useAction(onChange);
  const [open, setOpen] = useState<AgentId | null>(null);
  return <SettingsGroup label="Agents" note="Signed in once, for all your cloud chats.">
    {error && <SettingsBlockRow><p role="alert" className="text-meta text-destructive">{error}</p></SettingsBlockRow>}
    {(Object.keys(CLOUD_AGENTS) as AgentId[]).map(agent => {
      const { name } = CLOUD_AGENTS[agent];
      const signedIn = agents[agent];
      return <div key={agent}>
        <SettingsRow lead={<HarnessMark harness={agent} size={16} />} label={name} description={signedIn ? signedInWith(agent, signedIn.way) : "Not signed in"} control={<>
          {signedIn && <Button variant="ghost" disabled={busy} aria-label={`Sign out of ${name}`} onClick={() => void act(async () => { await cloudProjects.signOutAgent(agent); })}>Sign out</Button>}
          <Button variant="outline" aria-expanded={open === agent} aria-label={`${signedIn ? "Change" : "Sign in to"} ${name}`} onClick={() => setOpen(open === agent ? null : agent)}>{signedIn ? "Change" : "Sign in"}</Button>
        </>} />
        {open === agent && <div className="pb-5 pl-9"><AgentSignIn agent={agent} onSignedIn={() => { setOpen(null); onChange(); }} /></div>}
      </div>;
    })}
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
      {projects.map(project => <SettingsRow key={project.id} lead={<GitBranch size={14} aria-hidden="true" />} label={project.repo} openLabel={project.repo} description={setupState(project.setUp, project.build)} onOpen={() => onOpen(project)} />)}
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
  return <SettingsPage title={repo} description={project ? setupState(project.setup !== null, project.build?.state ?? null) : undefined} breadcrumb={[{ label: "Cloud", onClick: onBack }, { label: repo }]}>
    {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
    {!project && !error && <SkeletonRows label="Loading the project" rows={3} lead="icon" trailing />}
    {project && <>
      <Keys project={project} onChange={change} />
      <Websites project={project} onChange={change} />
      <Environment project={project} onChange={change} />
      <SettingsGroup label="Remove">
        <SettingsRow label="Remove this project" description="Deletes its computers, keys and setup. The repository and its pull requests stay." control={<Button variant="destructive-ghost" onClick={() => setRemoving(true)}>Remove project</Button>} />
      </SettingsGroup>
    </>}
    <RemoveDialog open={removing} id={id} repo={repo} onClose={() => setRemoving(false)} onRemoved={onBack} />
  </SettingsPage>;
}

interface Part {
  project: ProjectView;
  onChange: (project: ProjectView) => void;
}

/** A terminal starts at `name: command`; the lines under it belong to it. */
const terminalText = (terminals: Setup["terminals"]) => terminals.map(({ name, command }) => `${name}: ${command}`).join("\n");
function readTerminals(text: string): Setup["terminals"] {
  const terminals: Setup["terminals"] = [];
  for (const line of text.split("\n")) {
    const [, name, command] = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line) ?? [];
    const last = terminals.at(-1);
    if (name !== undefined) terminals.push({ name, command });
    else if (last) last.command += `\n${line}`;
    else if (line.trim()) terminals.push({ name: "app", command: line });
  }
  return terminals.map(({ name, command }) => ({ name, command: command.trim() }));
}

const asDraft = (setup: Setup | null) => ({ install: setup?.install ?? "", start: setup?.start ?? "", terminals: terminalText(setup?.terminals ?? []), notes: setup?.notes ?? "" });
type Draft = ReturnType<typeof asDraft>;
const SCRIPTS: readonly { field: keyof Draft; label: string; description: string; rows: number }[] = [
  { field: "install", label: "Install", description: "Runs once on a clean computer, in the repository. Every new chat starts on a copy of the result.", rows: 6 },
  { field: "start", label: "Start", description: "Runs on each copy before the agent begins: services the app needs, such as a database.", rows: 3 },
  { field: "terminals", label: "Terminals", description: "Programs that keep running, one on each line, as name: command.", rows: 3 },
  { field: "notes", label: "Notes for the agent", description: "How to open the app, sign in and run its tests.", rows: 4 },
];

/** The project's setup, which an agent writes in a chat and a person may change here. */
function Environment({ project: { id, setup, build }, onChange }: Part) {
  const { busy, error, act } = useAction(onChange);
  const [draft, setDraft] = useState<Draft | null>(null);
  const saved = asDraft(setup);
  const shown = draft ?? saved;
  const dirty = SCRIPTS.some(({ field }) => shown[field] !== saved[field]);
  const about = !setup ? "In a new cloud chat, press Set up and an agent writes this. You can also write it yourself."
    : build?.state === "building" ? "Building. New chats use the last build that worked until it is done."
    : build?.state === "failed" ? "New chats use the last build that worked, if there is one."
    : "New chats start on the last build. It is built again when something changes.";
  const save = () => act(() => cloudProjects.setSetup(id, { ...shown, terminals: readTerminals(shown.terminals) })).then(done => { if (done) setDraft(null); });
  return <>
    <SettingsGroup label="Environment">
      <SettingsRow label={setupState(setup !== null, build?.state ?? null)} description={<>{about}{error && <span role="alert" className="block text-destructive">{error}</span>}</>}
        control={setup && <Button variant="outline" disabled={busy || build?.state === "building"} onClick={() => void act(() => cloudProjects.build(id))}>Build now</Button>} />
      {build?.tail && <SettingsBlockRow label="End of the build's output"><pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-caption text-muted-foreground">{build.tail}</pre></SettingsBlockRow>}
      {SCRIPTS.map(({ field, label, description, rows }) => <SettingsBlockRow key={field} label={label} description={description}>
        <TextArea label={label} rows={rows} value={shown[field]} disabled={busy} onChange={value => setDraft({ ...shown, [field]: value })} />
      </SettingsBlockRow>)}
    </SettingsGroup>
    <SaveBar dirty={dirty} saving={busy} onSave={() => void save()} onDiscard={() => setDraft(null)} saveLabel="Save and build" />
  </>;
}

function Keys({ project: { id, keys }, onChange }: Part) {
  const { busy, error, act } = useAction(onChange);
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
  const { busy, error, act } = useAction(onChange);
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
      <DialogHeader><DialogTitle>Remove {repo}?</DialogTitle><DialogDescription>Its computers, keys and setup are deleted, and its cloud chats cannot go on. The repository and its pull requests stay.</DialogDescription></DialogHeader>
      {error && <p role="alert" className="px-6 text-meta text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>Remove</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
