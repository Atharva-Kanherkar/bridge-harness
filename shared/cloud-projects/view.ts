/** What the projects server (cloud/projects) shows the app. Key values are never part of it. */

export type Phase = "preparing" | "signin" | "setup" | "waiting" | "checking" | "ready" | "working" | "stopped";

export interface HomeView {
  github: { login: string; repos: { id: number; name: string; private: boolean }[] } | null;
  /** False until this deployment has a GitHub App and the caller cannot create it. */
  canConnect: boolean;
  projects: { id: string; repo: string; phase: Phase; needs: number }[];
}

export interface ProjectView {
  id: string;
  repo: string;
  login: string;
  phase: Phase;
  problem: string | null;
  claudeLink: string | null;
  /** Null until an agent has set the project up, which the first chat has it do. */
  setUp: { summary: string; skipped: { what: string; why: string }[] } | null;
  sites: string[];
  keys: { name: string; at: number }[];
  requests: { id: number; kind: "key" | "site" | "question" | "message"; name: string; why: string }[];
}

export interface ChatView {
  project: ProjectView;
  /** Whether the project's computer works for this chat. The others wait. */
  active: boolean;
  working: boolean;
  pr: { number: number; url: string } | null;
  /** What the agent wrote, in the Claude CLI's `stream-json` format. */
  lines: { seq: number; line: string }[];
  /** In the answer to a message that started new work: the last line that is not part of it. */
  from?: number;
}
