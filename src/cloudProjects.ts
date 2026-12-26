import type { HomeView, Phase, ProjectView } from "../shared/cloud-projects/view";
import { bridgeApi } from "./api";

export type { HomeView, Phase, ProjectView };
export type CloudProject = ProjectView["project"];
export type CloudRequest = CloudProject["requests"][number];
export type CloudEvent = ProjectView["events"][number];

/** What the server's refusals mean, in words that say what to do. */
const REFUSALS: Readonly<Record<string, string>> = {
  not_open_yet: "Cloud projects are not open to this account yet.",
  unauthorized: "Sign in to Bridge again.",
  github_not_set_up: "GitHub is not set up for cloud projects yet.",
  repo_not_connected: "Bridge can no longer reach that repository. Connect GitHub again.",
  too_many_projects: "You have as many cloud projects as this account can hold. Remove one first.",
  computers_unavailable: "Cloud computers are not available right now.",
  code_refused: "Claude did not accept that code. Open the new link and copy the code again.",
  already_answered: "That was answered already.",
  busy: "The agent is still working. Wait for it to finish, or stop it.",
  not_ready: "Finish setting the project up first.",
  not_now: "The project moved on. Look again.",
  not_found: "This cloud project no longer exists.",
  keys_unavailable: "Keys cannot be stored right now.",
};
const DETAILS: Readonly<Record<string, string>> = {
  empty_key: "A key cannot be empty.",
  too_large: "These keys are too large to store.",
  names: "A key's name can only have letters, numbers and underscores.",
  sites: "Write a website as example.com or *.example.com.",
};

async function call<T>(verb: "get" | "post" | "delete", path: string, body?: unknown): Promise<T> {
  const { status, body: answer } = await bridgeApi.callCloudProjects(verb, path, body);
  if (status < 400) return answer as T;
  const { error, detail } = (answer ?? {}) as { error?: string; detail?: string };
  throw new Error(DETAILS[detail ?? ""] ?? REFUSALS[error ?? ""] ?? "Bridge Cloud did not answer as expected. Try again.");
}

const at = (id: string, action = "") => `/v1/projects/${id}${action && `/${action}`}`;

export const cloudProjects = {
  home: () => call<HomeView>("get", "/v1/home"),
  /** `more`: choose further repositories for a GitHub account that is already connected. */
  connectGitHub: (more: boolean) => call<{ url: string; code: string }>("post", "/v1/github/connect", { more }),
  create: (repo: number) => call<{ id: string }>("post", "/v1/projects", { repo }),
  read: (id: string, after: number) => call<ProjectView>("get", `${at(id)}?after=${after}`),
  remove: (id: string) => call<unknown>("delete", at(id)),
  /** Without a code: a new sign-in link. */
  signInToClaude: (id: string, code?: string) => call<ProjectView>("post", at(id, "claude"), code === undefined ? {} : { code }),
  setKeys: (id: string, values: Record<string, string | null>) => call<ProjectView>("post", at(id, "keys"), { values }),
  /** `null` is a no: the agent goes on without it. */
  answer: (id: string, request: number, text: string | null) => call<ProjectView>("post", at(id, "answer"), { request, text }),
  setSites: (id: string, sites: string[]) => call<ProjectView>("post", at(id, "sites"), { sites }),
  startTask: (id: string, text: string) => call<ProjectView>("post", at(id, "tasks"), { text }),
  tell: (id: string, text: string) => call<ProjectView>("post", at(id, "tell"), { text }),
  stop: (id: string) => call<ProjectView>("post", at(id, "stop")),
  retry: (id: string) => call<ProjectView>("post", at(id, "retry")),
};

/** Whether the agent or a computer is doing something right now. */
export const isBusy = (phase: Phase): boolean => phase === "preparing" || phase === "setup" || phase === "checking" || phase === "working";

export const PHASE_LABEL: Readonly<Record<Phase, string>> = {
  preparing: "Getting ready",
  signin: "Sign in to Claude",
  setup: "Setting up",
  waiting: "Needs you",
  checking: "Checking the setup",
  ready: "Ready",
  working: "Working",
  stopped: "Stopped",
};

/** The values in a pasted `.env` file. A quoted value may span lines. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  const line = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|([^\r\n]*))/gm;
  for (const [, name, double, single, bare] of text.matchAll(line)) {
    const value = double !== undefined
      ? double.replace(/\\([\s\S])/g, (_, char: string) => ({ n: "\n", r: "\r", t: "\t" })[char] ?? char)
      : single ?? bare.replace(/[ \t]+#.*$/, "").trim();
    if (value) values[name] = value;
  }
  return values;
}
