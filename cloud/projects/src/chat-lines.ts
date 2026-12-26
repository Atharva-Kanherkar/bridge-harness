import type { Step } from "./computer";

/**
 * A chat is kept in the agent's own format, one JSON object a line, so the app
 * shows it like any other chat. These are the lines Bridge adds to it.
 */
export interface Line {
  type: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  is_error?: boolean;
}

export function read(line: string): Line | null {
  try {
    return JSON.parse(line) as Line;
  } catch {
    return null;
  }
}

const id = () => `bridge-${crypto.randomUUID()}`;

export const said = (text: string) => JSON.stringify({ type: "assistant", message: { id: id(), role: "assistant", content: [{ type: "text", text }] } });

export const done = () => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "" });
export const stopped = () => JSON.stringify({ type: "result", subtype: "interrupted", is_error: false, result: "" });
export const failed = (problem: string) => JSON.stringify({ type: "result", subtype: "error", is_error: true, result: problem });

const started = (use: string, command: string) =>
  JSON.stringify({ type: "assistant", message: { id: id(), role: "assistant", content: [{ type: "tool_use", id: use, name: "Bash", input: { command, description: "On an empty computer" } }] } });
const ended = (use: string, text: string, bad: boolean) =>
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: use, content: text, is_error: bad }] } });

const nameOf = (step: Step) => `${step.part}-${step.at}`;

/** What changed on the empty computer since the last look, as commands that started and ended. */
export function steps(check: string, before: readonly Step[], now: readonly Step[]): string[] {
  const known = new Map(before.map(step => [nameOf(step), step]));
  return now.flatMap(step => {
    const use = `check-${check}-${nameOf(step)}`;
    const old = known.get(nameOf(step));
    const added = old ? [] : [started(use, step.name)];
    if (step.code !== undefined && old?.code === undefined) added.push(ended(use, step.code === 0 ? `Done in ${step.seconds ?? 0} seconds` : `Exit code ${step.code}\n${step.tail ?? ""}`, step.code !== 0));
    return added;
  });
}
