// A stand-in for the projects server, for `bun run dev` and component tests.
// The first chat signs its agent in; a setup chat asks for some answers.

import type { ChatView, HomeView, ProjectView, Setup } from "../shared/cloud-projects/view";
import { isAgent, PLAN, type AgentId } from "../shared/cloud-projects/agents";
import { SET_UP_MESSAGE } from "./cloudProjects";
import type { CloudAgentSignIn, CloudProjectsAnswer, CloudProjectsVerb } from "./types";

/** How a turn of the stand-in agent shows in its chat. */
export interface MockCloudTurn {
  say: (text: string) => void;
  run: (command: string) => void;
  wait: () => void;
  finish: () => void;
}
interface Chat {
  agent: AgentId;
  project: ProjectView;
  phase: ChatView["phase"];
  requests: ChatView["requests"];
  text: string;
  turn: MockCloudTurn | null;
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

/** Puts the stand-in at a step, for tests and screenshots. */
export function resetCloudProjectsMock(start: MockCloudStart = null): void {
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
  const chat: Chat = { agent, project: chats.get(session)?.project ?? projects[0] ?? add(1), phase: "working", requests: [], text, turn };
  chats.set(session, chat);
  if (agents[agent]) return work(chat);
  chat.phase = "signin";
  turn.wait();
}

/** Signs an agent in, and lets the chats that waited for it go on. */
function signIn(agent: AgentId, way: string): void {
  agents = { ...agents, [agent]: { way, at: 0 } };
  for (const chat of chats.values()) {
    if (chat.phase !== "signin" || chat.agent !== agent) continue;
    chat.phase = "working";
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
  turn.say("I read the README, the lockfile and the checks. The shop needs Node 22 and Postgres.");
  turn.run("npm ci");
  turn.say("It installs. Checkout and receipts need a few things from you.");
  chat.phase = "waiting";
  chat.requests = structuredClone(REQUESTS);
  turn.wait();
}

function done(chat: Chat): void {
  chat.phase = "ready";
  chat.turn?.finish();
  chat.turn = null;
}

/** Once nothing is open, the setup chat goes on to its end. */
function settle(chat: Chat): void {
  if (chat.phase !== "waiting" || chat.requests.length > 0) return;
  chat.turn?.run("npm run dev");
  chat.turn?.run("bridge build");
  chat.turn?.say("The setup is saved. New chats start on a computer that has it.");
  Object.assign(chat.project, { setup: SETUP, build: { state: "ready", at: 0 } });
  done(chat);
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
    settle(chat);
  } else if (action === "answer") {
    const request = chat.requests.find(entry => entry.id === body.request);
    if (!request) return refuse(409, "already_answered");
    if (body.allow) chat.project.sites.push(request.name);
    chat.requests = chat.requests.filter(entry => entry !== request);
    settle(chat);
  }
  const { phase, requests } = chat;
  return ok({ phase, working: chat.turn !== null, signIn: phase === "signin" ? chat.agent : null, requests, pr: null, lines: [] } satisfies ChatView);
}

export async function mockCallCloudProjects(verb: CloudProjectsVerb, path: string, given?: unknown): Promise<CloudProjectsAnswer> {
  const body = (given ?? {}) as Given;
  if (path === "/v1/home") return ok({ github, canConnect: true, agents, projects: projects.map(({ id, repo, setup, build }) => ({ id, repo, setUp: setup !== null, build: build?.state ?? null })) } satisfies HomeView);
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
