import type { BuildView, ChatView, HomeView, Phase, ProjectView, Setup } from "../shared/cloud-projects/view";
import { CLOUD_AGENTS, PLAN, wayOf, type AgentId } from "../shared/cloud-projects/agents";
import { bridgeApi } from "./api";

export type { ChatView, HomeView, Phase, ProjectView, Setup };
export type CloudRequest = ChatView["requests"][number];

/** What the "Set up" button of a new cloud chat sends. */
export const SET_UP_MESSAGE = "Set up your environment for this repo.";

/** What the server's refusals mean, in words that say what to do. */
const REFUSALS: Readonly<Record<string, string>> = {
  not_open_yet: "Cloud projects are not open to this account yet.",
  unauthorized: "Sign in to Bridge again.",
  github_not_set_up: "GitHub is not set up for cloud projects yet.",
  repo_not_connected: "Bridge can no longer reach that repository. Connect GitHub again.",
  too_many_projects: "You have as many cloud projects as this account can hold. Remove one first.",
  computers_unavailable: "Cloud computers are not available right now.",
  sign_in_refused: "That sign-in does not look right. Check it and try again.",
  already_answered: "That was answered already.",
  not_now: "The chat moved on. Look again.",
  not_found: "This is no longer in Bridge Cloud.",
  keys_unavailable: "Keys cannot be stored right now.",
};
const DETAILS: Readonly<Record<string, string>> = {
  empty_key: "A key cannot be empty.",
  too_large: "These keys are too large to store.",
  names: "A key's name can only have letters, numbers and underscores.",
  sites: "Write a website as example.com or *.example.com.",
};

async function call<T>(verb: "get" | "post" | "delete", path: string, body?: unknown, explain?: (detail: string) => string | undefined): Promise<T> {
  const { status, body: answer } = await bridgeApi.callCloudProjects(verb, path, body);
  if (status < 400) return answer as T;
  const { error, detail } = (answer ?? {}) as { error?: string; detail?: string };
  if (error === "bad_setup" && detail) throw new Error(`The setup was not saved: ${detail}.`);
  throw new Error(explain?.(detail ?? "") ?? DETAILS[detail ?? ""] ?? REFUSALS[error ?? ""] ?? "Bridge Cloud did not answer as expected. Try again.");
}

const at = (id: string, action = "") => `/v1/projects/${id}${action && `/${action}`}`;
const chat = (session: string, action = "") => `/v1/chats/${session}${action && `/${action}`}`;

export const cloudProjects = {
  home: () => call<HomeView>("get", "/v1/home"),
  /** `more`: choose further repositories for a GitHub account that is already connected. */
  connectGitHub: (more: boolean) => call<{ url: string; code: string }>("post", "/v1/github/connect", { more }),
  create: (repo: number) => call<{ id: string }>("post", "/v1/projects", { repo }),
  /** Keeps a key or a company's provider as the agent's sign-in, in place of the last one. */
  signInAgent: (agent: AgentId, way: string, values: Record<string, string>) => call<unknown>("post", `/v1/agents/${agent}`, { way, values }, detail => {
    const field = wayOf(agent, way)?.fields.find(entry => entry.id === detail);
    return field && `${field.label} does not look right. Check it and try again.`;
  }),
  /** The next cloud chat with it asks for a new sign-in. */
  signOutAgent: (agent: AgentId) => call<unknown>("post", `/v1/agents/${agent}/forget`),
  read: (id: string) => call<ProjectView>("get", at(id)),
  remove: (id: string) => call<unknown>("delete", at(id)),
  setKeys: (id: string, values: Record<string, string | null>) => call<ProjectView>("post", at(id, "keys"), { values }),
  setSites: (id: string, sites: string[]) => call<ProjectView>("post", at(id, "sites"), { sites }),
  /** Saves how computers are prepared, and builds one to copy. */
  setSetup: (id: string, setup: Setup) => call<ProjectView>("post", at(id, "setup"), { setup }),
  build: (id: string) => call<ProjectView>("post", at(id, "build")),
};

/** What a chat's agent waits for. The agent's lines are left out: core reads those. */
export const cloudChat = {
  read: (session: string) => call<ChatView>("get", chat(session)),
  setKeys: (session: string, values: Record<string, string>) => call<ChatView>("post", chat(session, "keys"), { values }),
  /** After a no, the agent goes on without it. */
  answer: (session: string, request: number, allow: boolean) => call<ChatView>("post", chat(session, "answer"), { request, allow }),
};

/** How an agent is signed in for the cloud, in a few words. */
export function signedInWith(agent: AgentId, way: string): string {
  return way === PLAN ? `Your plan (${CLOUD_AGENTS[agent].plan})` : wayOf(agent, way)?.label ?? "Signed in";
}

/** How far a project's setup is, in a few words. */
export function setupState(setUp: boolean, build: BuildView["state"] | null): string {
  if (!setUp) return "Not set up yet";
  if (build === "building") return "Building its setup";
  return build === "failed" ? "The last build of its setup failed" : "Ready";
}

/** The values in a pasted `.env` file. A quoted value may span lines. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  const line = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|([^\r\n]*))/gm;
  for (const [, name, double, single, bare] of text.matchAll(line)) {
    const value = double !== undefined
      ? double.replace(/\\([\s\S])/g, (_, char: string) => ({ n: "\n", r: "\r", t: "\t" })[char] ?? char)
      : single ?? bare.replace(/(^|[ \t]+)#.*$/, "").trim();
    if (value) values[name] = value;
  }
  return values;
}
