/** What the projects server (cloud/projects) shows the app. Key values are never part of it. */
import type { AgentId } from "./agents";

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
  /** The agents the person signed in for the cloud, which count for every project, and how each one signs in. */
  agents: Partial<Record<AgentId, { way: string; at: number }>>;
  projects: {
    id: string;
    repo: string;
    setUp: boolean;
    build: BuildView["state"] | null;
    /** The step an agent is at that sets it up right now, from 1. */
    step?: number;
  }[];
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
  /** The chat shows a setup as steps, with what it waits for among them. */
  steps?: boolean;
  /** The agent that has to be signed in before the chat can go on. */
  signIn: AgentId | null;
  requests: { id: number; kind: "key" | "site"; name: string; why: string; optional: boolean }[];
  pr: { number: number; url: string } | null;
  /** What happened in the chat: `{"type":"bridge","events":[…]}` in Bridge's own events, or `{"type":"bridge_memory",…}` for something to remember. */
  lines: { seq: number; line: string }[];
  /** In the answer to a message that started new work: the last line that is not part of it. */
  from?: number;
}
