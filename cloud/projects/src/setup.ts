import type { Setup } from "../../../shared/cloud-projects/view";

const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const isKeyName = (name: unknown): name is string => typeof name === "string" && KEY_NAME.test(name);

const MAX_SCRIPT = 60_000;
const MAX_NOTES = 12_000;
const MAX_TERMINALS = 20;
const FIELDS = ["install", "start", "terminals", "notes"];

const text = (value: unknown, field: string, max: number): string | { problem: string } => {
  if (value === undefined) return "";
  if (typeof value !== "string") return { problem: `${field} must be text` };
  return value.length > max ? { problem: `${field} is longer than ${max} characters` } : value.trim();
};

/** The setup an agent or a person hands in, or why it cannot be used. */
export function parseSetup(raw: unknown): { setup: Setup } | { problem: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { problem: "the setup must be an object" };
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).find(key => !FIELDS.includes(key));
  if (unknown) return { problem: `"${unknown.slice(0, 40)}" is not a field of the setup` };
  const install = text(input.install, "install", MAX_SCRIPT);
  const start = text(input.start, "start", MAX_SCRIPT);
  const notes = text(input.notes, "notes", MAX_NOTES);
  for (const value of [install, start, notes]) if (typeof value !== "string") return value;
  const terminals = [];
  if (input.terminals !== undefined && !Array.isArray(input.terminals)) return { problem: "terminals must be a list" };
  for (const entry of (input.terminals ?? []) as { name?: unknown; command?: unknown }[]) {
    if (typeof entry?.name !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(entry.name)) return { problem: "each terminal needs a name of letters, digits, - and _" };
    if (typeof entry.command !== "string" || !entry.command.trim() || entry.command.length > MAX_SCRIPT) return { problem: `terminal ${entry.name} needs a command` };
    terminals.push({ name: entry.name, command: entry.command.trim() });
  }
  if (terminals.length > MAX_TERMINALS) return { problem: `at most ${MAX_TERMINALS} terminals` };
  if (!install && !start && terminals.length === 0) return { problem: "the setup has nothing to install and nothing to start" };
  return { setup: { install: install as string, start: start as string, terminals, notes: notes as string } };
}

/** Keys for a shell to load: exported, and quoted so that nothing in one runs. */
export function shellExports(values: Iterable<readonly [string, string]>): string {
  return [...values].map(([name, value]) => `export ${name}='${value.replaceAll("'", `'\\''`)}'\n`).join("");
}
