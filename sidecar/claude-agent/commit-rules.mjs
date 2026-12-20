// Team rules checked at `git commit` and `gh pr create`, on every harness
// Bridge can hook: Claude (this sidecar), Codex (`commit-check.mjs`, a Codex
// `PreToolUse` hook) and OpenCode 1.x (`opencode-commit-plugin.mjs`).
//
// Bridge hands a chat's shared rules that name files (`path_globs`) to the
// harness before a turn (bridge-core `taste::rule_reminders`). When the agent
// runs a shell command that commits or opens a pull request, the check lists
// the files that command carries. The first time a rule covers one of them,
// the command is paused once, before it runs, and the agent gets the rules;
// the retry goes through. A later commit for a rule already paused for gets
// the rules as a note and runs. A slow or failed git read, a bad rules file,
// or any error means the command runs untouched: the check never fails closed.

import { execFile } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** Rules one reminder may hold, as in bridge-core `MAX_REMINDERS_PER_TURN`. */
export const MAX_RULES = 8;
/** Characters of rule lines one reminder may hold. */
export const MAX_CHARS = 2_000;
/** The whole git read, every command together. */
export const GIT_TIMEOUT_MS = 3_000;

/** `**` spans folders; `*` and `?` stay in one. A port of bridge-core
 *  `policy::glob_matches`; testing/fixtures/taste-rule-globs.json holds both. */
export function globMatches(pattern, path) {
  return segmentsMatch(pattern.split("/"), path.split("/"));
}

function segmentsMatch(pattern, path) {
  if (pattern.length === 0) return path.length === 0;
  const [head, ...rest] = pattern;
  if (head === "**") {
    if (rest.length === 0) return true;
    for (let skip = 0; skip <= path.length; skip += 1) {
      if (segmentsMatch(rest, path.slice(skip))) return true;
    }
    return false;
  }
  if (path.length === 0) return false;
  return segmentMatches(head, path[0]) && segmentsMatch(rest, path.slice(1));
}

function segmentMatches(pattern, segment) {
  const p = [...pattern];
  const s = [...segment];
  let pi = 0;
  let si = 0;
  let star = -1;
  let starS = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      pi += 1;
      si += 1;
    } else if (pi < p.length && p[pi] === "*") {
      star = pi;
      starS = si;
      pi += 1;
    } else if (star >= 0) {
      pi = star + 1;
      starS += 1;
      si = starS;
    } else {
      return false;
    }
  }
  return p.slice(pi).every((character) => character === "*");
}

/** Whether a rule's glob covers a repository path, as bridge-core
 *  `taste::chat_rules::glob_covers` decides it: a glob without a `/` names a
 *  file in any folder. */
export function globCovers(glob, path) {
  if (typeof glob !== "string" || typeof path !== "string") return false;
  const pattern = glob.trim().replace(/^(\.\/)+/, "");
  const file = path.replace(/^(\.\/)+/, "");
  if (!pattern || !file) return false;
  if (pattern.includes("/")) return globMatches(pattern, file);
  return globMatches(pattern, file.slice(file.lastIndexOf("/") + 1));
}

/** Only well-formed rules, so a bad frame can never break the hook. */
export function sanitizeRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.flatMap((rule) => {
    if (!rule || typeof rule.id !== "string" || typeof rule.line !== "string" || !Array.isArray(rule.globs)) return [];
    const globs = rule.globs.filter((glob) => typeof glob === "string" && glob.trim());
    return globs.length ? [{ id: rule.id, line: rule.line, globs }] : [];
  });
}

const VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

function words(piece) {
  return (piece.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
}

/** Which checkpoint a Bash command reaches, and the folder it runs git in:
 *  `{ kind: "commit" | "pr", dir }`, or null. Follows `cd` and `git -C`
 *  through `&&`, `;` and `|` chains. A heuristic: a command that hides the
 *  commit (an alias, a script) gets no reminder, never a wrong one. */
export function checkpointOf(command, cwd) {
  if (typeof command !== "string" || !command) return null;
  let dir = cwd;
  for (const piece of command.split(/&&|\|\||[;|\n]/)) {
    let tokens = words(piece.trim());
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
    if (tokens[0] === "env" || tokens[0] === "command") tokens = tokens.slice(1);
    if (tokens[0] === "cd" && tokens[1]) {
      dir = resolve(dir ?? ".", tokens[1]);
      continue;
    }
    if (tokens[0] === "git") {
      let at = 1;
      let gitDir = dir;
      while (at < tokens.length && tokens[at].startsWith("-")) {
        if (tokens[at] === "-C" && tokens[at + 1]) gitDir = resolve(gitDir ?? ".", tokens[at + 1]);
        at += VALUE_OPTIONS.has(tokens[at]) ? 2 : 1;
      }
      if (tokens[at] === "commit") return { kind: "commit", dir: gitDir };
    }
    if (tokens[0] === "gh") {
      const pr = tokens.indexOf("pr");
      if (pr > 0 && tokens[pr + 1] === "create") return { kind: "pr", dir };
    }
  }
  return null;
}

function runGit(dir, args, timeout) {
  return new Promise((resolvePromise, reject) => {
    if (timeout <= 0) {
      reject(new Error("git read timed out"));
      return;
    }
    execFile("git", ["-C", dir, ...args], { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolvePromise(String(stdout));
    });
  });
}

const lines = (output) => output.split("\0").map((path) => path.trim()).filter(Boolean);

/** The files a commit or a pull request holds, relative to the repository.
 *  A commit: every change against HEAD, staged or not, and untracked files,
 *  since the same command may still `git add` them. A pull request: the
 *  branch against its merge base with origin/HEAD, origin/main or main. */
export async function changedFiles({ kind, dir }, run = runGit, timeoutMs = GIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  const git = (args) => run(dir, args, deadline - Date.now());
  if (kind === "commit") {
    // An unborn branch has no HEAD: everything staged is the commit.
    const tracked = await git(["diff", "--name-only", "-z", "HEAD"]).catch(() => git(["diff", "--name-only", "-z", "--cached"]));
    const untracked = await git(["ls-files", "--others", "--exclude-standard", "--full-name", "-z"]);
    return [...new Set([...lines(tracked), ...lines(untracked)])];
  }
  for (const ref of ["origin/HEAD", "origin/main", "main"]) {
    const base = (await git(["merge-base", "HEAD", ref]).catch(() => "")).trim();
    if (base) return lines(await git(["diff", "--name-only", "-z", base, "HEAD"]));
  }
  return [];
}

/** Paths written in the command itself, relative to `dir`. A command that
 *  writes a file and commits it in one go (`printf ... > src/a.ts && git add
 *  src/a.ts && git commit`) has nothing on disk when the check runs. A
 *  heuristic: a word with a `/` that is not an option, a URL or a variable. */
export function pathsInCommand(command, dir) {
  if (typeof command !== "string" || !command) return [];
  const found = new Set();
  for (const word of words(command.replace(/[<>|;&()]+/g, " "))) {
    let path = word.replace(/[,:]+$/, "");
    if (!path.includes("/") || path.startsWith("-") || path.includes("://") || path.includes("$") || /\s/.test(path)) continue;
    if (isAbsolute(path)) {
      if (!dir) continue;
      path = relative(dir, path);
      if (!path || path.startsWith("..")) continue;
    }
    path = path.replace(/^(\.\/)+/, "");
    if (path && !path.startsWith("../")) found.add(path);
  }
  return [...found];
}

/** The rules whose globs cover any of these files. */
function covering(rules, files) {
  return rules.filter((rule) => rule.globs.some((glob) => files.some((file) => globCovers(glob, file))));
}

/** Up to `MAX_RULES` rules and `MAX_CHARS` characters of their lines; the
 *  first always goes, however long. */
function pick(rules) {
  const chosen = [];
  let chars = 0;
  for (const rule of rules) {
    const length = rule.line.length + 1;
    if (chosen.length === MAX_RULES || (chosen.length && chars + length > MAX_CHARS)) break;
    chars += length;
    chosen.push(rule);
  }
  return { chosen, left: rules.length - chosen.length };
}

function moreLine(left) {
  if (left === 0) return "";
  return left === 1
    ? "\n1 more team rule covers these files; it is in this chat's team rules."
    : `\n${left} more team rules cover these files; they are in this chat's team rules.`;
}

const what = (kind) => (kind === "pr" ? "this pull request" : "this commit");

/** The note for these rules and files, or null when none covers one. */
export function reminderFor(rules, files, kind) {
  const { chosen, left } = pick(covering(rules, files));
  if (!chosen.length) return null;
  return `Team rules your organization's admins set cover files in ${what(kind)}. Check the changes against them first, and fix anything that breaks one:\n${chosen.map((rule) => rule.line).join("\n")}${moreLine(left)}`;
}

/** What to do with a commit or pull request whose files are these:
 *  `{ action: "pause", ids, text }` the first time a rule covers them,
 *  `{ action: "note", ids: [], text }` when every covering rule was already
 *  paused for, or null. Only the rules a pause shows are in `ids`: rules past
 *  the caps pause a later commit. */
export function decide(rules, files, kind, paused = new Set()) {
  const covered = covering(rules, files);
  if (!covered.length) return null;
  const fresh = covered.filter((rule) => !paused.has(rule.id));
  if (!fresh.length) return { action: "note", ids: [], text: reminderFor(covered, files, kind) };
  const { chosen, left } = pick(fresh);
  const text = `Bridge paused ${what(kind)} once, before it ran. This is not an error. Team rules your organization's admins set cover files in it. Check the changes against them and fix anything that breaks one, then run the same command again; it will go through:\n${chosen.map((rule) => rule.line).join("\n")}${moreLine(left)}`;
  return { action: "pause", ids: chosen.map((rule) => rule.id), text };
}

/** The verdict for one shell command, marking the rules a pause showed in
 *  `paused`. Null for a command that neither commits nor opens a PR, or when
 *  no rule covers its files. Throws when git does: callers let the command
 *  run. */
export async function check({ command, cwd, rules, paused, run = runGit, timeoutMs = GIT_TIMEOUT_MS }) {
  if (!rules?.length) return null;
  const checkpoint = checkpointOf(command, cwd);
  if (!checkpoint?.dir) return null;
  const started = Date.now();
  const files = new Set(await changedFiles(checkpoint, run, timeoutMs));
  const written = pathsInCommand(command, checkpoint.dir);
  if (written.length) {
    // Paths in the command are relative to its folder; git's are relative to
    // the repository's top.
    const left = timeoutMs - (Date.now() - started);
    const prefix = (await run(checkpoint.dir, ["rev-parse", "--show-prefix"], left).catch(() => "")).trim();
    for (const path of written) files.add(`${prefix}${path}`);
  }
  const verdict = decide(rules, [...files], checkpoint.kind, paused);
  if (verdict?.action === "pause") for (const id of verdict.ids) paused.add(id);
  return verdict;
}

/** The rules in a file Bridge wrote (a JSON array), or none. */
export function rulesFromFile(path, read = readFileSync) {
  try {
    return sanitizeRules(JSON.parse(read(path, "utf8")));
  } catch {
    return [];
  }
}

/** The rule ids a hook process already paused for, kept beside the rules
 *  file, since a Codex hook is a new process every time. */
export function pausedFromFile(path, read = readFileSync) {
  try {
    const ids = JSON.parse(read(path, "utf8"));
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function savePaused(path, paused) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify([...paused]));
  renameSync(temporary, path);
}

/** `check` for a hook that runs outside the sidecar (Codex, OpenCode): the
 *  rules come from the file `BRIDGE_COMMIT_RULES` names, and what it paused
 *  for is kept in `<file>.paused`. */
export async function checkWithFile({ command, cwd, rulesPath, run = runGit, timeoutMs = GIT_TIMEOUT_MS }) {
  if (typeof rulesPath !== "string" || !rulesPath) return null;
  const rules = rulesFromFile(rulesPath);
  if (!rules.length) return null;
  const pausedPath = `${rulesPath}.paused`;
  const paused = pausedFromFile(pausedPath);
  const verdict = await check({ command, cwd, rules, paused, run, timeoutMs });
  if (verdict?.action === "pause") savePaused(pausedPath, paused);
  return verdict;
}

/** The rules Bridge last sent, and the PreToolUse hook that applies them. */
export function createCommitRules({ run = runGit, timeoutMs = GIT_TIMEOUT_MS, log = (message) => process.stderr.write(`${message}\n`) } = {}) {
  let rules = [];
  // Rules this sidecar paused a command for. Lives as long as the process: a
  // relaunched chat may pause once more.
  const paused = new Set();
  async function commitRulesPreToolUse(input = {}) {
    try {
      if (!rules.length || input.tool_name !== "Bash") return { continue: true };
      const verdict = await check({ command: input.tool_input?.command, cwd: input.cwd, rules, paused, run, timeoutMs });
      if (!verdict) return { continue: true };
      if (verdict.action === "pause") {
        return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.text } };
      }
      return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: verdict.text } };
    } catch (error) {
      log(`[bridge] team rules not checked at ${input.tool_name ?? "a tool"}: ${error?.message ?? error}`);
      return { continue: true };
    }
  }
  return {
    set(next) {
      rules = sanitizeRules(next);
    },
    rules: () => rules,
    hook: commitRulesPreToolUse,
  };
}
