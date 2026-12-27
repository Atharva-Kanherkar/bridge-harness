import type { BuildResult } from "./project";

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
  message?: { model?: string };
}

/** What Claude's program itself says in the agent's place, such as an error. The end of the turn says it again. */
export const isNotice = (line: Line): boolean => line.type === "assistant" && line.message?.model === "<synthetic>";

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

/** The build of a setup, shown as a command: once when it starts, once when it ends. */
export const buildStarted = (use: string) =>
  JSON.stringify({ type: "assistant", message: { id: id(), role: "assistant", content: [{ type: "tool_use", id: use, name: "Bash", input: { command: "bridge build", description: "Run the install script on a clean computer" } }] } });
export const buildEnded = (use: string, { ok, code, seconds, tail }: BuildResult) => {
  const content = ok ? `Done in ${seconds} seconds` : code === null ? tail : `Exit code ${code}\n${tail}`;
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: use, content, is_error: !ok }] } });
};
