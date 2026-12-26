// A stand-in for the projects server, for `bun run dev` and component tests:
// a project gets ready as it is read, and its first chat waits for some answers.

import type { ChatView, HomeView, Phase, ProjectView } from "../shared/cloud-projects/view";
import type { CloudProjectsAnswer, CloudProjectsVerb } from "./types";

type Stored = { project: ProjectView; reads: number };
/** How a turn of the stand-in agent shows in its chat. */
export interface MockCloudTurn {
  say: (text: string) => void;
  run: (command: string) => void;
  wait: () => void;
  finish: () => void;
}

const REPOS = [
  { id: 1, name: "acme/storefront", private: true },
  { id: 2, name: "acme/api", private: true },
  { id: 3, name: "acme/website", private: false },
];
const REQUESTS: ProjectView["requests"] = [
  { id: 1, kind: "key", name: "PAYMENTS_SECRET_KEY", why: "Checkout cannot take a payment without it. A test key is enough: Dashboard, Developers, API keys." },
  { id: 2, kind: "key", name: "MAIL_API_KEY", why: "Order receipts are sent through the mail provider." },
  { id: 3, kind: "site", name: "api.payments.example", why: "The checkout page calls the payment provider." },
  { id: 4, kind: "question", name: "", why: "The seed script makes an admin and a shopper. Which one should later agents sign in as?" },
];

let github: HomeView["github"] = null;
let projects: Stored[] = [];
let chats = new Map<string, { stored: Stored; turn: MockCloudTurn | null }>();

/** Puts the stand-in at a step, for tests and screenshots. */
export function resetCloudProjectsMock(phase: Phase | "connected" | null = null): void {
  github = phase === null ? null : { login: "sam", repos: REPOS };
  projects = [];
  chats = new Map();
  if (phase !== null && phase !== "connected") move(add(1), phase);
}

function add(repo: number): Stored {
  const stored: Stored = {
    project: {
      id: String(projects.length + 1).padStart(20, "0"), repo: REPOS.find(entry => entry.id === repo)?.name ?? "acme/storefront", login: "sam", phase: "preparing",
      problem: null, claudeLink: null, setUp: null, sites: [], keys: [], requests: [],
    },
    reads: 0,
  };
  projects.unshift(stored);
  return stored;
}

function move(stored: Stored, phase: Phase): void {
  const { project } = stored;
  stored.reads = 0;
  project.phase = phase;
  project.claudeLink = phase === "signin" ? "https://claude.ai/oauth/authorize?code=true" : null;
  project.requests = phase === "waiting" ? structuredClone(REQUESTS) : [];
  project.problem = phase === "stopped" ? "The computer did not start." : null;
}

/** A message to a cloud chat in mock mode. The first one sets the project up. */
export function mockCloudTurn(session: string, turn: MockCloudTurn): void {
  github ??= { login: "sam", repos: REPOS };
  const stored = chats.get(session)?.stored ?? projects[0] ?? add(1);
  chats.set(session, { stored, turn });
  if (stored.project.setUp) return finish(session);
  turn.say("This project is new here, so I set it up first: install it, run it and use it like a person would. That happens once. Then I start on your message.");
  turn.run("npm ci");
  turn.run("npm test");
  turn.say("The shop runs and its tests pass. Checkout needs a few things from you.");
  move(stored, "waiting");
  turn.wait();
}

function finish(session: string): void {
  const chat = chats.get(session);
  if (!chat?.turn) return;
  const { stored, turn } = chat;
  chat.turn = null;
  stored.project.setUp ??= { summary: "A shop with a web app and an API. Sign-in, search and a test checkout work.", skipped: [{ what: "Native app build", why: "It needs a Mac." }] };
  move(stored, "ready");
  turn.run("npm test -- cart");
  turn.say("The cart dropped its last item when two tabs were open. It keeps it now.\n\nI opened [#128](https://github.com/acme/storefront/pull/128).");
  turn.finish();
}

/** Once nothing is open, the chat that waited goes on. */
function settle(stored: Stored): void {
  if (stored.project.phase !== "waiting" || stored.project.requests.length > 0) return;
  move(stored, "ready");
  for (const [session, chat] of chats) if (chat.stored === stored) finish(session);
}

const ok = (body: unknown): CloudProjectsAnswer => ({ status: 200, body: structuredClone(body) });
const refuse = (status: number, error: string): CloudProjectsAnswer => ({ status, body: { error } });

export async function mockCallCloudProjects(verb: CloudProjectsVerb, path: string, given?: unknown): Promise<CloudProjectsAnswer> {
  const body = (given ?? {}) as { repo?: number; code?: string; values?: Record<string, string | null>; request?: number; text?: string | null; sites?: string[] };
  if (path === "/v1/home") return ok({ github, canConnect: true, projects: projects.map(({ project }) => ({ id: project.id, repo: project.repo, phase: project.phase, needs: project.requests.length + (project.phase === "signin" ? 1 : 0) })) } satisfies HomeView);
  if (path === "/v1/github/connect") {
    github = { login: "sam", repos: REPOS };
    return ok({ url: "https://github.com/login/oauth/authorize", code: "7F3A-19CE" });
  }
  if (path === "/v1/projects") return ok({ id: add(body.repo ?? 1).project.id });
  const chat = chats.get(/^\/v1\/chats\/([\w-]+)$/.exec(path)?.[1] ?? "");
  if (chat) return ok({ project: chat.stored.project, active: true, working: chat.turn !== null, pr: null, lines: [] } satisfies ChatView);
  const [, id, action] = /^\/v1\/projects\/(\w+)(?:\/(\w+))?$/.exec(path) ?? [];
  const stored = projects.find(entry => entry.project.id === id);
  if (!stored) return refuse(404, "not_found");
  const { project } = stored;
  if (verb === "delete") { projects = projects.filter(entry => entry !== stored); return ok({ removed: true }); }
  switch (action) {
    case undefined:
      if (project.phase === "preparing" && ++stored.reads >= 2) move(stored, "signin");
      break;
    case "claude":
      if (body.code === "wrong") return refuse(400, "code_refused");
      if (body.code) move(stored, "ready");
      break;
    case "keys":
      for (const [name, value] of Object.entries(body.values ?? {})) {
        project.keys = project.keys.filter(key => key.name !== name);
        if (value !== null) project.keys.push({ name, at: 0 });
        project.requests = project.requests.filter(request => request.kind !== "key" || request.name !== name);
      }
      settle(stored);
      break;
    case "answer": {
      const request = project.requests.find(entry => entry.id === body.request);
      if (!request) return refuse(409, "already_answered");
      if (request.kind === "site" && body.text !== null) project.sites.push(request.name);
      project.requests = project.requests.filter(entry => entry !== request);
      settle(stored);
      break;
    }
    case "sites":
      project.sites = body.sites ?? [];
      break;
    case "retry":
      move(stored, "preparing");
      break;
    default:
      return refuse(404, "not_found");
  }
  return ok(project);
}
