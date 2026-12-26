/** What the projects server (cloud/projects) shows the app. Key values are never part of it. */

export type Phase = "preparing" | "signin" | "setup" | "waiting" | "checking" | "ready" | "working" | "stopped";

export interface HomeView {
  github: { login: string; repos: { id: number; name: string; private: boolean }[] } | null;
  /** False until this deployment has a GitHub App and the caller cannot create it. */
  canConnect: boolean;
  projects: { id: string; repo: string; phase: Phase; needs: number }[];
}

export interface ProjectView {
  project: {
    id: string;
    repo: string;
    login: string;
    phase: Phase;
    work: "setup" | "task";
    problem: string | null;
    claudeLink: string | null;
    setUp: { summary: string; skipped: { what: string; why: string }[]; services: string[]; tests: number; proof: number } | null;
    steps: { part: string; name: string; running: boolean; code: number | null; seconds: number | null }[];
    sites: string[];
    keys: { name: string; at: number }[];
    requests: { id: number; kind: "key" | "site" | "question" | "message"; name: string; why: string }[];
    runs: { id: string; text: string; state: "working" | "done" | "stopped"; at: number; outcome: string; pr: { number: number; url: string } | null }[];
  };
  events: { seq: number; at: number; kind: string; text: string }[];
}
