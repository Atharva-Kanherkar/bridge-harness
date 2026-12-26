/**
 * What the setup agent hands in: how to get this project running, in a form
 * software can follow. It names keys and never holds a value.
 */
export interface Recipe {
  summary: string;
  /** Run once, in order, on a new computer, without any key. */
  install: string[];
  /** Kept running in the background, started in order. */
  services: Service[];
  /** The project's own tests. */
  tests: string[];
  /** Prove that the running app works: signed in, with data, talking to what it needs. */
  proof: string[];
  keys: { name: string; why: string }[];
  /** Files the project reads its keys from. Written by Bridge, never committed. */
  keyFiles: KeyFile[];
  /** For the agents that come after: how to open the app, sign in, and look at a change. */
  notes: string;
  skipped: { what: string; why: string }[];
}

export interface Service {
  name: string;
  start: string;
  /** A command that exits 0 once the service answers. */
  ready: string;
}

export interface KeyFile {
  path: string;
  /** The name the file uses, and the key it holds. */
  keys: Record<string, string>;
  /** Settings that are not secret, as lines of the same file. */
  text: string;
}

const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const isKeyName = (name: unknown): name is string => typeof name === "string" && KEY_NAME.test(name);

const MAX_COMMAND = 8_000;
const MAX_ITEMS = 60;

class Invalid extends Error {}
const fail = (reason: string): never => {
  throw new Invalid(reason);
};

function text(value: unknown, field: string, max: number, empty = false): string {
  if (typeof value !== "string" || (!empty && value.trim() === "")) return fail(`${field} must be text`);
  if (value.length > max) fail(`${field} is longer than ${max} characters`);
  return value.trim();
}

function list(value: unknown, field: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return fail(`${field} must be a list`);
  if (value.length > MAX_ITEMS) fail(`${field} has more than ${MAX_ITEMS} entries`);
  return value;
}

const commands = (value: unknown, field: string) => list(value, field).map((entry, at) => text(entry, `${field}[${at}]`, MAX_COMMAND));

function record(value: unknown, field: string): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : fail(`${field} must be an object`);
}

/** Inside the project, and not where Git keeps its own files. */
function insideProject(value: unknown, field: string): string {
  const path = text(value, field, 300);
  const parts = path.split("/");
  if (path.startsWith("/") || path.includes("\\") || /[\0\n\r]/.test(path) || parts.some(part => part === "" || part === "." || part === ".." || part === ".git")) {
    fail(`${field} must be a path inside the project`);
  }
  return path;
}

export function parseRecipe(raw: unknown): { recipe: Recipe } | { problem: string } {
  try {
    const input = record(raw, "the recipe");
    const known = ["summary", "install", "services", "tests", "proof", "keys", "keyFiles", "notes", "skipped"];
    const unknown = Object.keys(input).find(key => !known.includes(key));
    if (unknown) fail(`"${unknown.slice(0, 40)}" is not a field of the recipe`);

    const keys = list(input.keys, "keys").map((entry, at) => {
      const key = record(entry, `keys[${at}]`);
      const name = isKeyName(key.name) ? key.name : fail(`keys[${at}].name must be the name of an environment variable`);
      return { name, why: text(key.why, `keys[${at}].why`, 500) };
    });
    const recipe: Recipe = {
      summary: text(input.summary, "summary", 2_000),
      install: commands(input.install, "install"),
      services: list(input.services, "services").map((entry, at) => {
        const service = record(entry, `services[${at}]`);
        return {
          name: text(service.name, `services[${at}].name`, 60),
          start: text(service.start, `services[${at}].start`, MAX_COMMAND),
          ready: text(service.ready, `services[${at}].ready`, MAX_COMMAND),
        };
      }),
      tests: commands(input.tests, "tests"),
      proof: commands(input.proof, "proof"),
      keys,
      keyFiles: list(input.keyFiles, "keyFiles").map((entry, at) => {
        const file = record(entry, `keyFiles[${at}]`);
        const names = Object.entries(record(file.keys, `keyFiles[${at}].keys`)).map(([name, key]) => {
          if (!isKeyName(name)) fail(`keyFiles[${at}] uses a name that is not a variable name`);
          return keys.some(listed => listed.name === key) ? [name, key as string] : fail(`keyFiles[${at}] uses a key that is not listed in keys`);
        });
        return { path: insideProject(file.path, `keyFiles[${at}].path`), keys: Object.fromEntries(names) as Record<string, string>, text: text(file.text ?? "", `keyFiles[${at}].text`, 8_000, true) };
      }),
      notes: text(input.notes ?? "", "notes", 12_000, true),
      skipped: list(input.skipped, "skipped").map((entry, at) => {
        const skip = record(entry, `skipped[${at}]`);
        return { what: text(skip.what, `skipped[${at}].what`, 300), why: text(skip.why, `skipped[${at}].why`, 1_000) };
      }),
    };
    if (recipe.install.length === 0 && recipe.services.length === 0) fail("the recipe has nothing to install and nothing to start");
    if (recipe.tests.length + recipe.proof.length === 0) fail("the recipe has no tests and no proof, so nothing shows that it works");
    if (recipe.proof.length > 0 && recipe.services.length === 0) fail("proof needs a running app, but services is empty");
    return { recipe };
  } catch (error) {
    if (error instanceof Invalid) return { problem: error.message };
    throw error;
  }
}

function quote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]*$/.test(value)) return value;
  return value.includes("'") ? `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`").replaceAll("\n", "\\n")}"` : `'${value}'`;
}

/**
 * A dotenv file. Single quotes are read literally by every common reader and by
 * a shell; the double-quoted form is only for a value that has one inside.
 */
export function dotenv(values: Record<string, string>): string {
  return Object.entries(values).map(([name, value]) => `${name}=${quote(value)}\n`).join("");
}

/** The same values for a shell to load: exported, and quoted so that nothing in one runs. */
export function shellExports(values: Record<string, string>): string {
  return Object.entries(values).map(([name, value]) => `export ${name}='${value.replaceAll("'", `'\\''`)}'\n`).join("");
}
