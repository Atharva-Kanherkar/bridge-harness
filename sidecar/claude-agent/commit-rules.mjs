// Team rules checked again at `git commit` and `gh pr create`.
//
// Bridge sends a chat's shared rules that name files (`path_globs`) in a
// `commit_rules` frame before a turn, and again only when the list changes
// (bridge-core `taste::rule_reminders`). When Claude runs a Bash command that
// commits or opens a pull request, this hook lists the files that commit or
// pull request holds, and hands the agent the rules that cover any of them as
// `additionalContext`. It never denies or rewrites a command: a rule is the
// agent's to apply, and a slow or failed git read means no reminder, not a
// blocked commit.

import { execFile } from "node:child_process";
import { resolve } from "node:path";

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

/** The reminder for these rules and files, or null when none covers one. */
export function reminderFor(rules, files, kind) {
  const covering = rules.filter((rule) => rule.globs.some((glob) => files.some((file) => globCovers(glob, file))));
  if (!covering.length) return null;
  const chosen = [];
  let chars = 0;
  for (const rule of covering) {
    const length = rule.line.length + 1;
    if (chosen.length === MAX_RULES || (chosen.length && chars + length > MAX_CHARS)) break;
    chars += length;
    chosen.push(rule.line);
  }
  const what = kind === "pr" ? "this pull request" : "this commit";
  const left = covering.length - chosen.length;
  const more = left === 0 ? "" : left === 1 ? "\n1 more team rule covers these files; it is in this chat's team rules." : `\n${left} more team rules cover these files; they are in this chat's team rules.`;
  return `Team rules your organization's admins set cover files in ${what}. Check the changes against them first, and fix anything that breaks one:\n${chosen.join("\n")}${more}`;
}

/** The rules Bridge last sent, and the PreToolUse hook that applies them. */
export function createCommitRules({ run = runGit, timeoutMs = GIT_TIMEOUT_MS, log = (message) => process.stderr.write(`${message}\n`) } = {}) {
  let rules = [];
  async function commitRulesPreToolUse(input = {}) {
    try {
      if (!rules.length || input.tool_name !== "Bash") return { continue: true };
      const checkpoint = checkpointOf(input.tool_input?.command, input.cwd);
      if (!checkpoint?.dir) return { continue: true };
      const files = await changedFiles(checkpoint, run, timeoutMs);
      const context = reminderFor(rules, files, checkpoint.kind);
      if (!context) return { continue: true };
      return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context } };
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
