// A stand-in for the projects server, for `bun run dev` and component tests.
// The first chat signs its agent in; a setup chat asks for some answers.

import { COMPUTER_PARTS, isOver, SETUP_ORDER, type SetupProgress, type SetupStep } from "../shared/cloud-projects/setup-progress";
import type { ChatView, HomeView, ProjectView, Setup } from "../shared/cloud-projects/view";
import { isAgent, PLAN, type AgentId } from "../shared/cloud-projects/agents";
import { SET_UP_MESSAGE } from "./cloudProjects";
import type { CloudAgentSignIn, CloudProjectsAnswer, CloudProjectsVerb } from "./types";

/** How a turn of the stand-in agent shows in its chat. */
export interface MockCloudTurn {
  say: (text: string) => void;
  run: (command: string, output?: string, seconds?: number) => void;
  setup: (progress: SetupProgress) => void;
  wait: () => void;
  goOn: () => void;
  finish: () => void;
}
interface Chat {
  agent: AgentId;
  project: ProjectView;
  phase: ChatView["phase"];
  requests: ChatView["requests"];
  text: string;
  turn: MockCloudTurn | null;
  progress: SetupProgress | null;
}

/** What the stand-in starts from: nothing, GitHub alone, or a project whose setup was built. */
export type MockCloudStart = "connected" | "ready" | "failed" | null;

const REPOS = [
  { id: 1, name: "Atharva-Kanherkar/bridge-harness", private: true },
  { id: 2, name: "acme/api", private: true },
  { id: 3, name: "acme/website", private: false },
];
const REQUESTS: ChatView["requests"] = [
  { id: 1, kind: "key", name: "PAYMENTS_SECRET_KEY", why: "Checkout cannot take a payment without it. A test key is enough: Dashboard, Developers, API keys.", optional: false },
  { id: 2, kind: "key", name: "MAIL_API_KEY", why: "Order receipts are sent through the mail provider.", optional: false },
  { id: 3, kind: "site", name: "api.payments.example", why: "The checkout page calls the payment provider.", optional: false },
];
const MINUTE = 60_000;
/** What happens in the setup chat, with the time each part takes in a real one. A test has no pause between them. */
type Scene = (chat: Chat) => void;
const at = (step: SetupStep, words: string, ms: number, more: Partial<SetupProgress> = {}): Scene => chat => show(chat, step, words, ms, more);
const ran = (command: string, output?: string, seconds?: number): Scene => chat => chat.turn?.run(command, output, seconds);
const SPECS = { system: "Ubuntu 26.04", cpus: 8, memoryGb: 16, diskGb: 99 };
const ASKED = REQUESTS.map(({ kind, name, optional }) => ({ kind, name, optional, state: "open" as const }));
const FIRST: Scene[] = [
  at("computer", COMPUTER_PARTS[1], 5_000, { specs: SPECS }),
  at("computer", COMPUTER_PARTS[2], 4_000),
  at("read", "How it installs and runs", 7_000),
  ran("cat README.md", "# Storefront"),
  ran("cat package.json", "}"),
  ran("cat .nvmrc compose.yaml", "    image: postgres:17"),
  ran("cat .github/workflows/checks.yml", "      - run: npm test"),
  ran("cat CONTRIBUTING.md", "Run one test with npm test -- <name>."),
  at("read", "How it installs and runs", 28_000, { needs: ASKED }),
  at("install", "System packages", 2_000),
  ran("bridge step install \"System packages\" && sudo apt-get install -y postgresql-17", "Success. You can now start the database server.", 52),
  ran("nvm install", "Now using node v22.12.0", 9),
  chat => {
    chat.turn?.say("I asked for two keys and a website.");
    chat.requests = structuredClone(REQUESTS);
    chat.phase = "waiting";
    at("install", "System packages", MINUTE, { state: "waiting" })(chat);
    chat.turn?.wait();
  },
];
const THEN: Scene[] = [
  at("install", "Project packages", 0),
  ran("bridge step install \"Project packages\" && npm ci", "added 1284 packages in 38s", 38),
  ran("npm run generate", "Generated 41 files", 6),
  ran("npm run db:migrate", "Applied 23 migrations", 4),
  at("test", "Starting the app", 2 * MINUTE),
  ran("npm run dev", "Ready on http://localhost:3000", 3),
  at("test", "Buying something", 40_000),
  ran("npx playwright test checkout", "1 passed (9.4s)", 12),
  ran("npm test -- cart", "Tests  18 passed (18)", 5),
  chat => chat.turn?.say("The shop runs here. It opens on port 3000, sign-in works and a test order goes through. Receipts are not sent yet: the mail provider has not approved the sender."),
  chat => at("clean", "The install, from scratch", 50_000, { script: SETUP.install })(chat),
  chat => {
    chat.turn?.run("bridge build", "Done in 164 seconds", 164);
    at("clean", "New chats start on it", 164_000, { state: "ready" })(chat);
    Object.assign(chat.project, { setup: SETUP, build: { state: "ready", at: 0 } });
    done(chat);
  },
];

const SETUP: Setup = {
  install: "sudo apt-get install -y postgresql\nnpm ci\nnpm run generate",
  start: "sudo service postgresql start\nnpm run db:seed",
  terminals: [{ name: "web", command: "npm run dev" }],
  notes: "The shop opens on port 3000. Sign in as shopper@example.com. One test: npm test -- cart",
};

let github: HomeView["github"] = null;
let agents: HomeView["agents"] = {};
/** Sign-ins in the browser that end with the next look. */
let approving = new Set<string>();
let projects: ProjectView[] = [];
let chats = new Map<string, Chat>();
/** The pause between two parts of a setup. */
let pace = 1_100;

/** Puts the stand-in at a step, for tests and screenshots. */
export function resetCloudProjectsMock(start: MockCloudStart = null): void {
  pace = 0;
  github = start === null ? null : { login: "sam", repos: REPOS };
  agents = start === "ready" || start === "failed" ? { claude: { way: PLAN, at: 0 } } : {};
  approving = new Set();
  projects = [];
  chats = new Map();
  if (start === "ready" || start === "failed") {
    Object.assign(add(1), { setup: SETUP, build: start === "ready" ? { state: "ready", at: 0 } : { state: "failed", at: 0, tail: "npm error code ERESOLVE\nnpm error could not resolve dependency" }, sites: ["api.payments.example"], keys: [{ name: "PAYMENTS_SECRET_KEY", at: 0 }] });
  }
}

function add(repo: number): ProjectView {
  const project: ProjectView = { id: String(projects.length + 1).padStart(20, "0"), repo: REPOS.find(entry => entry.id === repo)?.name ?? REPOS[0].name, login: "sam", setup: null, build: null, sites: [], keys: [] };
  projects.unshift(project);
  return project;
}

/** A message to a cloud chat in mock mode. */
export function mockCloudTurn(session: string, harness: string, text: string, turn: MockCloudTurn): void {
  github ??= { login: "sam", repos: REPOS };
  const agent = isAgent(harness) ? harness : "claude";
  const chat: Chat = { agent, project: chats.get(session)?.project ?? projects[0] ?? add(1), phase: "working", requests: [], text, turn, progress: null };
  chats.set(session, chat);
  if (agents[agent]) return work(chat);
  chat.phase = "signin";
  if (text === SET_UP_MESSAGE) show(chat, "computer", COMPUTER_PARTS[2], 9_000, { state: "waiting", signIn: agent, specs: SPECS });
  turn.wait();
}

/** Signs an agent in, and lets the chats that waited for it go on. */
function signIn(agent: AgentId, way: string): void {
  agents = { ...agents, [agent]: { way, at: 0 } };
  for (const chat of chats.values()) {
    if (chat.phase !== "signin" || chat.agent !== agent) continue;
    chat.phase = "working";
    chat.turn?.goOn();
    work(chat);
  }
}

export async function mockSignInCloudAgent(agent: string, start: boolean): Promise<CloudAgentSignIn> {
  if (start) approving.add(agent);
  else if (approving.delete(agent) && isAgent(agent)) {
    signIn(agent, PLAN);
    return { state: "done" };
  }
  return approving.has(agent) ? { state: "waiting" } : { state: "failed", problem: "No sign-in is running." };
}

function work(chat: Chat): void {
  const { turn } = chat;
  if (!turn) return;
  if (chat.text !== SET_UP_MESSAGE) {
    turn.run("npm test -- cart");
    turn.say("The cart dropped its last item when two tabs were open. It keeps it now.\n\nI opened [#128](https://github.com/acme/storefront/pull/128).");
    return done(chat);
  }
  play(chat, FIRST);
}

/** Plays one part after the other, until the chat ends or starts something else. */
function play(chat: Chat, [scene, ...rest]: Scene[]): void {
  if (!scene || !chat.turn) return;
  scene(chat);
  if (pace === 0) play(chat, rest);
  else setTimeout(() => play(chat, rest), pace);
}

/** `ms` is what the step that ran until now took. */
function show(chat: Chat, step: SetupStep, words: string, ms: number, more: Partial<SetupProgress>): void {
  const before = chat.progress ?? { repo: chat.project.repo, began: Date.now(), state: "working", at: 0, now: "computer", steps: { computer: { ms: 0, words: COMPUTER_PARTS[0] } }, needs: [], signIn: null };
  const ran = before.steps[before.now];
  const steps = { ...before.steps, ...(ran && { [before.now]: { ...ran, ms: ran.ms + ms } }) };
  chat.progress = { ...before, state: "working", signIn: null, ...more, at: Date.now(), now: step, steps: { ...steps, [step]: { ms: steps[step]?.ms ?? 0, words } } };
  chat.turn?.setup(chat.progress);
}
/** Tells the card what became of a key or a website. */
function answered(chat: Chat, names: readonly string[], state: "given" | "refused"): void {
  if (!chat.progress) return;
  show(chat, chat.progress.now, chat.progress.steps[chat.progress.now]?.words ?? "", 0, { state: chat.progress.state, needs: chat.progress.needs.map(need => (names.includes(need.name) ? { ...need, state } : need)) });
}

function settingUp(project: string): { step?: number } {
  const progress = [...chats.values()].find(chat => chat.project.id === project && chat.progress && !isOver(chat.progress))?.progress;
  return progress ? { step: SETUP_ORDER.indexOf(progress.now) + 1 } : {};
}

function done(chat: Chat): void {
  chat.phase = "ready";
  chat.turn?.finish();
  chat.turn = null;
}

/** Once nothing is open, the setup chat goes on to its end. */
function settle(chat: Chat): void {
  if (chat.phase !== "waiting" || chat.requests.length > 0) return;
  chat.phase = "working";
  chat.turn?.goOn();
  play(chat, THEN);
}

function keep(project: ProjectView, values: Record<string, string | null> = {}): void {
  for (const [name, value] of Object.entries(values)) {
    project.keys = project.keys.filter(key => key.name !== name);
    if (value !== null) project.keys.push({ name, at: 0 });
  }
}

const ok = (body: unknown): CloudProjectsAnswer => ({ status: 200, body: structuredClone(body) });
const refuse = (status: number, error: string, detail?: string): CloudProjectsAnswer => ({ status, body: { error, detail } });

interface Given {
  repo?: number;
  way?: string;
  values?: Record<string, string | null>;
  request?: number;
  allow?: boolean;
  sites?: string[];
  setup?: Setup;
}

function callChat(chat: Chat, action: string | undefined, body: Given): CloudProjectsAnswer {
  if (action === "keys") {
    keep(chat.project, body.values);
    chat.requests = chat.requests.filter(request => request.kind !== "key" || !(request.name in (body.values ?? {})));
    answered(chat, Object.keys(body.values ?? {}), "given");
    settle(chat);
  } else if (action === "answer") {
    const request = chat.requests.find(entry => entry.id === body.request);
    if (!request) return refuse(409, "already_answered");
    if (body.allow) chat.project.sites.push(request.name);
    chat.requests = chat.requests.filter(entry => entry !== request);
    answered(chat, [request.name], body.allow ? "given" : "refused");
    settle(chat);
  }
  const { phase, requests } = chat;
  return ok({ phase, working: chat.turn !== null, signIn: phase === "signin" ? chat.agent : null, requests, steps: chat.progress !== null && !isOver(chat.progress), pr: null, lines: [] } satisfies ChatView);
}

export async function mockCallCloudProjects(verb: CloudProjectsVerb, path: string, given?: unknown): Promise<CloudProjectsAnswer> {
  const body = (given ?? {}) as Given;
  if (path === "/v1/home") return ok({ github, canConnect: true, agents, projects: projects.map(({ id, repo, setup, build }) => ({ id, repo, setUp: setup !== null, build: build?.state ?? null, ...settingUp(id) })) } satisfies HomeView);
  const [, agent, forget] = /^\/v1\/agents\/(\w+)(\/forget)?$/.exec(path) ?? [];
  if (isAgent(agent)) {
    if (forget) delete agents[agent];
    else if (body.values?.key?.includes(" ")) return refuse(400, "sign_in_refused", "key");
    else signIn(agent, body.way ?? PLAN);
    return ok({});
  }
  if (path === "/v1/github/connect") {
    github = { login: "sam", repos: REPOS };
    return ok({ url: "https://github.com/login/oauth/authorize", code: "7F3A-19CE" });
  }
  if (path === "/v1/projects") return ok({ id: add(body.repo ?? 1).id });
  const [, kind, id, action] = /^\/v1\/(chats|projects)\/([\w-]+)(?:\/(\w+))?$/.exec(path) ?? [];
  const chat = kind === "chats" ? chats.get(id) : undefined;
  if (chat) return callChat(chat, action, body);
  const project = projects.find(entry => entry.id === id);
  if (!project) return refuse(404, "not_found");
  if (verb === "delete") { projects = projects.filter(entry => entry !== project); return ok({ removed: true }); }
  if (action === "keys") keep(project, body.values);
  if (action === "sites") project.sites = body.sites ?? [];
  if (action === "setup") project.setup = body.setup ?? null;
  if (action === "setup" || action === "build") project.build = { state: "building", at: 0 };
  // The next look finds the build done.
  else if (!action && project.build?.state === "building") { const seen = ok(project); project.build = { state: "ready", at: 0 }; return seen; }
  return ok(project);
}
