/** How far the setup of a project is. The projects server writes it into the chat, and the app draws it as steps. */
import type { AgentId } from "./agents";

/** What the "Set up" button of a new cloud chat sends. */
export const SET_UP_MESSAGE = "Set up your environment for this repo.";

/** The steps in their order. The agent reports `install` and `test`, Bridge knows the others. */
export const SETUP_STEPS = {
  computer: "Cloud computer",
  read: "Read the project",
  needs: "Keys and websites",
  install: "Install",
  test: "Start and test",
  clean: "Clean run",
} as const;
export type SetupStep = keyof typeof SETUP_STEPS;
export const SETUP_ORDER = Object.keys(SETUP_STEPS) as SetupStep[];

/** What makes a computer ready for the agent, in order. */
export const COMPUTER_PARTS = ["Starting the computer", "Getting your code", "Starting the agent"] as const;

export interface SetupNeed {
  kind: "key" | "site";
  name: string;
  optional: boolean;
  state: "open" | "given" | "refused";
}

/** What the computer is, as it says itself. */
export interface ComputerSpecs {
  system: string;
  cpus: number;
  memoryGb: number;
  diskGb: number;
}

export interface SetupProgress {
  repo: string;
  /** When it began, which tells one setup of a chat from the next. */
  began: number;
  /** `waiting`: for the person. `failed`: the clean run did not work. `stopped`: by the person, or by a problem. */
  state: "working" | "waiting" | "ready" | "failed" | "stopped";
  /** When this was written. */
  at: number;
  /** The step that runs: what the agent does from here on belongs to it. */
  now: SetupStep;
  /** The steps that have begun. `ms` leaves out the time spent waiting for the person. */
  steps: Partial<Record<SetupStep, { ms: number; words: string }>>;
  needs: SetupNeed[];
  /** The agent that waits to be signed in. */
  signIn: AgentId | null;
  specs?: ComputerSpecs;
  /** The install script, while the clean run has it. */
  script?: string;
}

export const isOver = ({ state }: Pick<SetupProgress, "state">): boolean => state === "ready" || state === "failed" || state === "stopped";
