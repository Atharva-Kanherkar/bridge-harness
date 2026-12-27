/** What the projects server (cloud/projects) shows the app. Key values are never part of it. */

/** How every computer of a project is prepared: Bridge runs `install` once and copies the result; `start` and `terminals` run on each copy. */
export interface Setup {
  install: string;
  start: string;
  terminals: { name: string; command: string }[];
  /** For the agents: how to open, use and test the project. */
  notes: string;
}

export interface BuildView {
  state: "building" | "ready" | "failed";
  at: number;
  /** The end of the output of an install that failed. */
  tail?: string;
}

export interface HomeView {
  github: { login: string; repos: { id: number; name: string; private: boolean }[] } | null;
  /** False until this deployment has a GitHub App and the caller cannot create it. */
  canConnect: boolean;
  /** Whether the person signed in to Claude, which counts for every project. */
  claude: boolean;
  projects: { id: string; repo: string; setUp: boolean; build: BuildView["state"] | null }[];
}

export interface ProjectView {
  id: string;
  repo: string;
  login: string;
  setup: Setup | null;
  build: BuildView | null;
  sites: string[];
  keys: { name: string; at: number }[];
}

export type Phase = "preparing" | "signin" | "working" | "waiting" | "building" | "ready";

export interface ChatView {
  phase: Phase;
  working: boolean;
  claudeLink: string | null;
  requests: { id: number; kind: "key" | "site"; name: string; why: string }[];
  pr: { number: number; url: string } | null;
  /** What the agent wrote, in the Claude CLI's `stream-json` format. */
  lines: { seq: number; line: string }[];
  /** In the answer to a message that started new work: the last line that is not part of it. */
  from?: number;
}
