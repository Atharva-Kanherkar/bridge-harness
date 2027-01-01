import { isOver, SETUP_STEPS, type SetupProgress } from "../../../shared/cloud-projects/setup-progress";
import type { BuildResult } from "./project";

/**
 * A chat is kept in Bridge's own events, as the Bridge on its computer tells
 * them, a few to a line. So the app shows it like any other chat, whichever
 * agent it runs on. These are the lines that are added here.
 */
const line = (...events: Record<string, unknown>[]) => JSON.stringify({ type: "bridge", events });

/** Whether a line from a computer has something for the app: events, or something the agent wants to remember. */
export const isLine = (text: string): boolean => /^\{"type": ?"bridge(_memory)?",/.test(text);

const over = (status: "completed" | "interrupted" | "failed") => ({ kind: "turn.completed", status });

export const said = (text: string) => line({ kind: "message.completed", itemId: `bridge-${crypto.randomUUID()}`, role: "assistant", status: "completed", text });
export const done = () => line(over("completed"));
export const stopped = () => line(over("interrupted"));
export const failed = (problem: string) => line(over("failed"), { kind: "error", status: "failed", text: problem });

/** How far a setup is. An app that does not know it shows the step as a tool that ran. */
export const setup = (progress: SetupProgress) =>
  line({
    kind: "tool.completed",
    itemId: `bridge-${crypto.randomUUID()}`,
    status: "completed",
    title: isOver(progress) ? `Setup ${progress.state}` : SETUP_STEPS[progress.now],
    text: progress.steps[progress.now]?.words ?? "",
    data: { cloudSetup: progress },
  });

/** The build of a setup, shown as a command: once when it starts, once when it ends. */
const build = { title: "bridge build", data: { command: "bridge build", description: "Run the install script on a clean computer" } };
export const buildStarted = (itemId: string) => line({ kind: "command.started", itemId, status: "inProgress", ...build });
export const buildEnded = (itemId: string, { ok, code, seconds, tail }: BuildResult) =>
  line({ kind: "command.completed", itemId, status: ok ? "completed" : "failed", ...build, text: ok ? `Done in ${seconds} seconds` : code === null ? tail : `Exit code ${code}\n${tail}` });
