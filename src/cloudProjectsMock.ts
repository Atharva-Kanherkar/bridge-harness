// A stand-in for the projects server, for `bun run dev` and component tests:
// one project that moves through every step as the screen reads it.

import type { CloudProjectsAnswer, CloudProjectsVerb } from "./types";
import type { HomeView, Phase, ProjectView } from "../shared/cloud-projects/view";

type Project = ProjectView["project"];
type Stored = ProjectView & { reads: number };

const REPOS = [
  { id: 1, name: "acme/storefront", private: true },
  { id: 2, name: "acme/api", private: true },
  { id: 3, name: "acme/website", private: false },
];
const REQUESTS: Project["requests"] = [
  { id: 1, kind: "key", name: "PAYMENTS_SECRET_KEY", why: "Checkout cannot take a payment without it. A test key is enough: Dashboard, Developers, API keys." },
  { id: 2, kind: "key", name: "MAIL_API_KEY", why: "Order receipts are sent through the mail provider." },
  { id: 3, kind: "site", name: "api.payments.example", why: "The checkout page calls the payment provider." },
  { id: 4, kind: "question", name: "", why: "The seed script makes an admin and a shopper. Which one should later agents sign in as?" },
];

let github: HomeView["github"] = null;
let projects: Stored[] = [];

/** Puts the stand-in at a step, for tests and screenshots. */
export function resetCloudProjectsMock(phase: Phase | "connected" | null = null): void {
  github = phase === null ? null : { login: "sam", repos: REPOS };
  projects = [];
  if (phase === null || phase === "connected") return;
  const stored = add(1);
  move(stored, phase);
}

function add(repo: number): Stored {
  const project: Project = {
    id: String(projects.length + 1).padStart(20, "0"), repo: REPOS.find(entry => entry.id === repo)?.name ?? "acme/storefront", login: "sam", phase: "preparing", work: "setup",
    problem: null, claudeLink: null, setUp: null, steps: [], sites: [], keys: [], requests: [], runs: [],
  };
  const stored = { project, events: [], reads: 0 };
  projects.unshift(stored);
  say(stored, "step", "Getting a computer ready");
  return stored;
}

function say(stored: Stored, kind: string, text: string): void {
  stored.events.push({ seq: stored.events.length + 1, at: 0, kind, text });
}

function move(stored: Stored, phase: Phase): void {
  const { project } = stored;
  stored.reads = 0;
  project.phase = phase;
  project.claudeLink = phase === "signin" ? "https://claude.ai/oauth/authorize?code=true" : null;
  if (phase === "setup") {
    say(stored, "step", "The agent is setting up the project");
    say(stored, "text", "This is a shop with a web app, an API and a database. I'll read how its CI builds it first.");
    say(stored, "tool", "Bash: npm ci");
  }
  if (phase === "waiting") {
    project.requests = [...REQUESTS];
    say(stored, "text", "The shop runs and its tests pass. Checkout needs the keys I asked for.");
  }
  if (phase === "checking" || phase === "ready" || phase === "working") {
    project.steps = [
      { part: "install", name: "npm ci", running: false, code: 0, seconds: 41 },
      { part: "services", name: "database", running: false, code: 0, seconds: 6 },
      { part: "services", name: "web", running: phase === "checking", code: phase === "checking" ? null : 0, seconds: phase === "checking" ? null : 9 },
      ...(phase === "checking" ? [] : [
        { part: "tests", name: "npm test", running: false, code: 0, seconds: 63 },
        { part: "proof", name: "node /opt/bridge/proof/checkout.js", running: false, code: 0, seconds: 18 },
      ]),
    ];
  }
  if (phase === "checking") say(stored, "step", "Following the recipe on an empty computer");
  if (phase === "ready" && !project.setUp) {
    project.setUp = { summary: "A shop with a web app and an API. Sign-in, search and a test checkout work.", services: ["database", "web"], tests: 1, proof: 1, skipped: [{ what: "Native app build", why: "It needs a Mac." }] };
    say(stored, "step", "The project works on an empty computer");
  }
  if (phase === "stopped") project.problem = "Claude stopped: You've hit your limit. It resets at 3pm.";
}

function onRead(stored: Stored): void {
  const { project } = stored;
  stored.reads++;
  if (stored.reads < 4) return;
  if (project.phase === "preparing") move(stored, "signin");
  else if (project.phase === "setup") move(stored, project.keys.length > 0 ? "checking" : "waiting");
  else if (project.phase === "checking") move(stored, "ready");
  else if (project.phase === "working") {
    const [run] = project.runs;
    if (run) {
      run.state = "done";
      run.pr ??= { number: 128, url: "https://github.com/acme/storefront/pull/128" };
      run.outcome = "The cart dropped its last item when two tabs were open. It keeps it now. I recorded both, before and after.";
      say(stored, "pr", run.pr.url);
    }
    move(stored, "ready");
  }
}

const ok = (body: unknown): CloudProjectsAnswer => ({ status: 200, body: structuredClone(body) });
const refuse = (status: number, error: string): CloudProjectsAnswer => ({ status, body: { error } });

export async function mockCallCloudProjects(verb: CloudProjectsVerb, path: string, given?: unknown): Promise<CloudProjectsAnswer> {
  const body = (given ?? {}) as { repo?: number; code?: string; values?: Record<string, string | null>; request?: number; text?: string | null; sites?: string[] };
  if (path === "/v1/home") return ok({ github, canConnect: true, projects: projects.map(({ project }) => ({ id: project.id, repo: project.repo, phase: project.phase, needs: project.requests.length })) } satisfies HomeView);
  if (path === "/v1/github/connect") {
    github = { login: "sam", repos: REPOS };
    return ok({ url: "https://github.com/login/oauth/authorize", code: "7F3A-19CE" });
  }
  if (path === "/v1/projects") return ok({ id: add(body.repo ?? 1).project.id });
  const [, id, action, after] = /^\/v1\/projects\/(\w+)(?:\/(\w+))?(?:\?after=(\d+))?$/.exec(path) ?? [];
  const stored = projects.find(entry => entry.project.id === id);
  if (!stored) return refuse(404, "not_found");
  const { project } = stored;
  if (verb === "delete") { projects = projects.filter(entry => entry !== stored); return ok({ removed: true }); }
  const settle = () => { if (project.phase === "waiting" && project.requests.length === 0) move(stored, "setup"); };
  switch (action) {
    case undefined:
      onRead(stored);
      return ok({ project, events: stored.events.filter(event => event.seq > Number(after ?? 0)) });
    case "claude":
      if (body.code === "wrong") return refuse(400, "code_refused");
      if (body.code) move(stored, "setup");
      break;
    case "keys":
      for (const [name, value] of Object.entries(body.values ?? {})) {
        project.keys = project.keys.filter(key => key.name !== name);
        if (value !== null) project.keys.push({ name, at: 0 });
        project.requests = project.requests.filter(request => request.kind !== "key" || request.name !== name);
      }
      settle();
      break;
    case "answer": {
      const request = project.requests.find(entry => entry.id === body.request);
      if (!request) return refuse(409, "already_answered");
      if (request.kind === "site" && body.text !== null) project.sites.push(request.name);
      project.requests = project.requests.filter(entry => entry !== request);
      settle();
      break;
    }
    case "sites":
      project.sites = body.sites ?? [];
      break;
    case "tasks":
      project.work = "task";
      project.runs.unshift({ id: String(project.runs.length + 1), text: body.text ?? "", state: "working", at: 0, outcome: "", pr: null });
      say(stored, "person", body.text ?? "");
      move(stored, "working");
      break;
    case "tell":
      say(stored, "person", body.text ?? "");
      if (project.phase === "ready" && project.runs[0]) { project.runs[0].state = "working"; move(stored, "working"); }
      else if (project.phase === "stopped") { project.problem = null; move(stored, "setup"); }
      break;
    case "stop":
      move(stored, "stopped");
      project.problem = "Stopped.";
      break;
    case "retry":
      project.problem = null;
      move(stored, "setup");
      break;
    default:
      return refuse(404, "not_found");
  }
  return ok({ project, events: [] });
}
