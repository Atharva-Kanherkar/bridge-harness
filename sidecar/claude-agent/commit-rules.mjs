// Team rules checked at `git commit` and `gh pr create`, on every harness
// Bridge can hook: Claude (this sidecar), Codex (`commit-check.mjs`, a Codex
// `PreToolUse` hook) and OpenCode 1.x (`opencode-plugin/index.mjs`).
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
import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Rules one reminder may hold, as in bridge-core `MAX_REMINDERS_PER_TURN`. */
export const MAX_RULES = 8;
/** Characters of rule lines one reminder may hold. */
export const MAX_CHARS = 2_000;
/** The whole git read, every command together. */
export const GIT_TIMEOUT_MS = 3_000;
/** How long a file-backed check waits for another one on the same chat. */
export const LOCK_WAIT_MS = 2_000;
/** A lock older than this was left by a check that died. */
export const LOCK_STALE_MS = 10_000;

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

/** The simple commands of a shell line, in order, each `{ words, writes }`.
 *  Quoted text is one word and never splits a command; heredoc bodies,
 *  here-strings and comments are data; `>` and `>>` targets are what the
 *  command writes. Not a shell: enough to tell which commands would run. */
export function commandsIn(command) {
  const commands = [];
  if (typeof command !== "string") return commands;
  const s = command;
  let words = [];
  let writes = [];
  let word = null;
  // What the next word is: a file the command writes, or data to drop.
  let target = null;
  let heredocs = [];
  const endWord = () => {
    if (word === null) return;
    if (target === "write") writes.push(word);
    else if (target !== "skip") words.push(word);
    target = null;
    word = null;
  };
  const endCommand = () => {
    endWord();
    target = null;
    if (words.length || writes.length) commands.push({ words, writes });
    words = [];
    writes = [];
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      if (s[i + 1] !== "\n") word = (word ?? "") + (s[i + 1] ?? "");
      i += 2;
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      const stop = end < 0 ? s.length : end;
      word = (word ?? "") + s.slice(i + 1, stop);
      i = stop + 1;
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < s.length && '"\\$`\n'.includes(s[j + 1])) {
          if (s[j + 1] !== "\n") text += s[j + 1];
          j += 2;
        } else {
          text += s[j];
          j += 1;
        }
      }
      word = (word ?? "") + text;
      i = j + 1;
    } else if (c === "#" && word === null) {
      const end = s.indexOf("\n", i);
      i = end < 0 ? s.length : end;
    } else if (c === "\n") {
      endCommand();
      i += 1;
      // The bodies of this line's heredocs: data up to each delimiter line.
      for (const { delimiter, strip } of heredocs) {
        while (i < s.length) {
          const end = s.indexOf("\n", i);
          const line = s.slice(i, end < 0 ? s.length : end);
          i = end < 0 ? s.length : end + 1;
          if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
      heredocs = [];
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i += 1;
    } else if (s.startsWith("<<<", i)) {
      endWord();
      target = "skip";
      i += 3;
    } else if (s.startsWith("<<", i)) {
      endWord();
      i += 2;
      const strip = s[i] === "-";
      if (strip) i += 1;
      while (s[i] === " " || s[i] === "\t") i += 1;
      let delimiter = "";
      while (i < s.length && !/[\s;&|<>()]/.test(s[i])) {
        if (s[i] === "'" || s[i] === '"') {
          const end = s.indexOf(s[i], i + 1);
          const stop = end < 0 ? s.length : end;
          delimiter += s.slice(i + 1, stop);
          i = stop + 1;
        } else if (s[i] === "\\") {
          delimiter += s[i + 1] ?? "";
          i += 2;
        } else {
          delimiter += s[i];
          i += 1;
        }
      }
      if (delimiter) heredocs.push({ delimiter, strip });
    } else if (c === ">" || c === "<" || (c === "&" && s[i + 1] === ">")) {
      // `2>`: the number names a descriptor, not a word.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      const writing = c !== "<";
      i += c === "&" ? 2 : 1;
      if (s[i] === ">" || s[i] === "|") i += 1;
      if (s[i] === "&") {
        // `2>&1`, `<&3`: a descriptor, not a file.
        i += 1;
        target = "skip";
      } else {
        target = writing ? "write" : "skip";
      }
    } else if (";&|()`".includes(c)) {
      endCommand();
      i += 1;
      if (";&|".includes(c) && s[i] === c) i += 1;
    } else {
      word = (word ?? "") + c;
      i += 1;
    }
  }
  endCommand();
  return commands;
}

/** A command's words past variable assignments and wrappers such as `env`. */
function program(words) {
  let rest = words;
  for (;;) {
    while (rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) rest = rest.slice(1);
    if (!["env", "command", "builtin", "time", "nohup", "exec"].includes(rest[0])) return rest;
    rest = rest.slice(1);
  }
}

const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/** `git [options] <name> <args>`, with the folder `-C` moves it to. */
function gitCall(words, dir) {
  if (words[0] !== "git") return null;
  let at = 1;
  let gitDir = dir;
  while (at < words.length && words[at].startsWith("-")) {
    if (words[at] === "-C" && words[at + 1]) gitDir = resolve(gitDir ?? ".", words[at + 1]);
    at += GIT_VALUE_OPTIONS.has(words[at]) ? 2 : 1;
  }
  return words[at] ? { name: words[at], args: words.slice(at + 1), dir: gitDir } : null;
}

/** What `git add <args>` stages: its pathspecs, and whether it takes every
 *  change (`-A`) or tracked ones only (`-u`). */
function addOf(args) {
  let all = false;
  let update = false;
  let ended = false;
  const specs = [];
  for (const arg of args) {
    if (!ended && arg === "--") ended = true;
    else if (!ended && arg.startsWith("--")) {
      if (arg === "--all" || arg === "--no-ignore-removal") all = true;
      if (arg === "--update") update = true;
    } else if (!ended && arg.startsWith("-") && arg.length > 1) {
      if (arg.includes("A")) all = true;
      if (arg.includes("u")) update = true;
    } else specs.push(arg);
  }
  return { all, update, specs };
}

const COMMIT_VALUE_SHORT = new Set(["m", "F", "C", "c", "t"]);
const COMMIT_VALUE_LONG = new Set(["--message", "--file", "--reuse-message", "--reedit-message", "--author", "--date", "--template", "--fixup", "--squash", "--cleanup", "--trailer", "--pathspec-from-file"]);

/** What `git commit <args>` takes beyond the index: everything tracked
 *  (`-a`), and its pathspecs. A message is never a path. */
function commitOf(args) {
  let all = false;
  let ended = false;
  const specs = [];
  for (let k = 0; k < args.length; k += 1) {
    const arg = args[k];
    if (ended) specs.push(arg);
    else if (arg === "--") ended = true;
    else if (arg.startsWith("--")) {
      const name = arg.split("=")[0];
      if (name === "--all") all = true;
      else if (COMMIT_VALUE_LONG.has(name) && !arg.includes("=")) k += 1;
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let at = 1; at < arg.length; at += 1) {
        if (arg[at] === "a") all = true;
        if (COMMIT_VALUE_SHORT.has(arg[at])) {
          if (at === arg.length - 1) k += 1;
          break;
        }
      }
    } else specs.push(arg);
  }
  return { all, specs };
}

const PR_VALUE_OPTIONS = new Set(["-t", "--title", "-b", "--body", "-F", "--body-file", "-a", "--assignee", "-l", "--label", "-m", "--milestone", "-p", "--project", "-r", "--reviewer", "-R", "--repo", "-T", "--template"]);

/** The base and head `gh pr create <args>` names, when it names them. */
function prOf(args) {
  let base = null;
  let head = null;
  for (let k = 0; k < args.length; k += 1) {
    const arg = args[k];
    const value = (short, long) => {
      if (arg === short || arg === long) return args[++k] ?? null;
      if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1);
      if (arg.startsWith(short) && arg.length > short.length && !arg.startsWith("--")) return arg.slice(short.length);
      return undefined;
    };
    const named = value("-B", "--base");
    if (named !== undefined) base = named;
    else {
      const other = value("-H", "--head");
      if (other !== undefined) head = other;
      else if (PR_VALUE_OPTIONS.has(arg)) k += 1;
    }
  }
  // `--head owner:branch` names a fork's branch; the branch is what is local.
  return { base, head: head?.includes(":") ? head.slice(head.indexOf(":") + 1) : head };
}

/** Files a command writes: its redirect targets, and what `tee`, `touch`,
 *  `cp`, `mv` and `install` write to. */
function writtenBy(words, writes) {
  const [name, ...args] = words;
  const plain = args.filter((arg) => !arg.startsWith("-"));
  if (name === "tee" || name === "touch") return [...writes, ...plain];
  if ((name === "cp" || name === "mv" || name === "install") && plain.length > 1) return [...writes, plain.at(-1)];
  return writes;
}

/** Which checkpoint a Bash command reaches, and what it carries:
 *  `{ kind: "commit", dir, all, specs, adds, writes }` or
 *  `{ kind: "pr", dir, base, head }`, or null. Follows `cd` and `git -C`.
 *  `adds` are the `git add` calls before the commit, `writes` the files
 *  commands before it write, each with its folder. A heuristic: a command
 *  that hides the commit (an alias, a script) gets no check, never a wrong one. */
export function checkpointOf(command, cwd) {
  let dir = cwd;
  const adds = [];
  const writes = [];
  for (const { words, writes: targets } of commandsIn(command)) {
    const run = program(words);
    if (run[0] === "cd") {
      if (run[1] && run[1] !== "-") dir = resolve(dir ?? ".", run[1]);
      continue;
    }
    const git = gitCall(run, dir);
    if (git?.name === "commit") return { kind: "commit", dir: git.dir, ...commitOf(git.args), adds, writes };
    if (git?.name === "add") adds.push({ dir: git.dir, ...addOf(git.args) });
    if (run[0] === "gh") {
      const pr = run.indexOf("pr");
      if (pr > 0 && run[pr + 1] === "create") return { kind: "pr", dir, ...prOf(run.slice(pr + 2)) };
    }
    for (const path of writtenBy(run, targets)) writes.push({ dir, path });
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

/** Whether a `git add` takes a file the command wrote: every file for `-A`
 *  with no pathspec, else a pathspec naming the file or a folder above it.
 *  `-u` adds tracked files only, and a written file may be new. */
function addTakes(step, written) {
  if (step.update && !step.all) return false;
  if (!step.specs.length) return step.all;
  const file = resolve(written.dir ?? ".", written.path);
  return step.specs.some((spec) => {
    if (spec === ":/") return true;
    const at = resolve(step.dir ?? ".", spec);
    return file === at || file.startsWith(at.endsWith(sep) ? at : `${at}${sep}`);
  });
}

/** The files a commit or a pull request holds, relative to the repository's
 *  top. A commit: what the index holds, plus what `-a`, its pathspecs and the
 *  `git add` calls before it take, plus files the command writes that such a
 *  `git add` takes (not on disk yet when the check runs). A pull request: the
 *  head against its merge base with the base it names, else origin/HEAD,
 *  origin/main or main. */
export async function changedFiles(checkpoint, run = runGit, timeoutMs = GIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  const git = (dir, args) => run(dir, args, deadline - Date.now());
  if (checkpoint.kind === "pr") return pullRequestFiles(checkpoint, git);
  const files = new Set();
  const take = (list) => list.forEach((file) => files.add(file));
  // `--no-renames`: a move counts both sides.
  take(lines(await git(checkpoint.dir, ["diff", "--cached", "--name-only", "-z", "--no-renames"])));
  const specsTail = (specs) => (specs.length ? ["--", ...specs] : []);
  const tracked = async (dir, specs) => {
    const tail = specsTail(specs);
    try {
      return lines(await git(dir, ["diff", "--name-only", "-z", "--no-renames", "HEAD", ...tail]));
    } catch (error) {
      if (deadline - Date.now() <= 0) throw error;
      // An unborn branch has no HEAD: the working tree against the index.
      return lines(await git(dir, ["diff", "--name-only", "-z", "--no-renames", ...tail]));
    }
  };
  const untracked = async (dir, specs) => lines(await git(dir, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", ...specsTail(specs)]));
  const prefixes = new Map();
  // Paths as the command wrote them, relative to the repository's top.
  const literal = async (dir, paths) => {
    if (!prefixes.has(dir)) prefixes.set(dir, (await git(dir, ["rev-parse", "--show-prefix"]).catch(() => "")).trim());
    const top = resolve(dir ?? ".", ...prefixes.get(dir).split("/").filter(Boolean).map(() => ".."));
    return paths.flatMap((path) => {
      if (!path || /[*?[]/.test(path) || path.startsWith(":") || path.includes("$")) return [];
      const file = relative(top, resolve(dir ?? ".", path)).split(sep).join("/");
      return file && !file.startsWith("..") && !isAbsolute(file) ? [file] : [];
    });
  };
  if (checkpoint.all) take(await tracked(checkpoint.dir, []));
  if (checkpoint.specs.length) {
    take(await tracked(checkpoint.dir, checkpoint.specs));
    take(await literal(checkpoint.dir, checkpoint.specs));
  }
  for (const step of checkpoint.adds) {
    if (!step.specs.length && !step.all && !step.update) continue;
    take(await tracked(step.dir, step.specs));
    if (!step.update || step.all) take(await untracked(step.dir, step.specs));
    take(await literal(step.dir, step.specs));
    for (const written of checkpoint.writes) if (addTakes(step, written)) take(await literal(written.dir, [written.path]));
  }
  return [...files];
}

async function pullRequestFiles({ dir, base, head }, git) {
  let tip = "HEAD";
  if (head) {
    for (const ref of [head, `origin/${head}`]) {
      const found = (await git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "")).trim();
      if (found) {
        tip = found;
        break;
      }
    }
  }
  for (const ref of base ? [`origin/${base}`, base] : ["origin/HEAD", "origin/main", "main"]) {
    const from = (await git(dir, ["merge-base", tip, ref]).catch(() => "")).trim();
    if (from) return lines(await git(dir, ["diff", "--name-only", "-z", "--no-renames", from, tip]));
  }
  return [];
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

function noteText(chosen, left, kind) {
  return `Team rules your organization's admins set cover files in ${what(kind)}. Check the changes against them first, and fix anything that breaks one:\n${chosen.map((rule) => rule.line).join("\n")}${moreLine(left)}`;
}

/** The note for these rules and files, or null when none covers one. */
export function reminderFor(rules, files, kind) {
  const { chosen, left } = pick(covering(rules, files));
  return chosen.length ? noteText(chosen, left, kind) : null;
}

/** What a check remembers: the rules it paused a command for, and the rules
 *  a pause or a note showed. */
export function emptyState() {
  return { paused: new Set(), shown: new Set() };
}

/** What to do with a commit or pull request whose files are these:
 *  `{ action: "pause", ids, shown, text }` when a covering rule was not
 *  paused for yet, `{ action: "note", ids: [], shown, text }` when every one
 *  was, or null. A pause marks every covering rule it found (`ids`), shown
 *  or not, so the retry of the same command is a note, never a second pause;
 *  that note shows first the rules the pause left out. */
export function decide(rules, files, kind, state = emptyState()) {
  const covered = covering(rules, files);
  if (!covered.length) return null;
  const fresh = covered.filter((rule) => !state.paused.has(rule.id));
  if (fresh.length) {
    const { chosen, left } = pick(fresh);
    const text = `Bridge paused ${what(kind)} once, before it ran. This is not an error. Team rules your organization's admins set cover files in it. Check the changes against them and fix anything that breaks one, then run the same command again; it will go through:\n${chosen.map((rule) => rule.line).join("\n")}${moreLine(left)}`;
    return { action: "pause", ids: fresh.map((rule) => rule.id), shown: chosen.map((rule) => rule.id), text };
  }
  const unseen = covered.filter((rule) => !state.shown.has(rule.id));
  const { chosen, left } = pick([...unseen, ...covered.filter((rule) => state.shown.has(rule.id))]);
  return { action: "note", ids: [], shown: chosen.map((rule) => rule.id), text: noteText(chosen, left, kind) };
}

/** Mark what a verdict paused for and showed. True when that changed. */
export function remember(state, verdict) {
  let changed = false;
  for (const [set, list] of [[state.paused, verdict?.ids], [state.shown, verdict?.shown]]) {
    for (const id of list ?? []) {
      if (set.has(id)) continue;
      set.add(id);
      changed = true;
    }
  }
  return changed;
}

/** The checkpoint a command reaches and the files it carries, or null for a
 *  command that neither commits nor opens a PR. Throws when git does. */
export async function collect({ command, cwd, run = runGit, timeoutMs = GIT_TIMEOUT_MS }) {
  const checkpoint = checkpointOf(command, cwd);
  if (!checkpoint?.dir) return null;
  return { kind: checkpoint.kind, files: await changedFiles(checkpoint, run, timeoutMs) };
}

/** The verdict for one shell command, remembered in `state`. Null for a
 *  command that neither commits nor opens a PR, or when no rule covers its
 *  files. Throws when git does: callers let the command run. The decision
 *  and the update run with no await between them. */
export async function check({ command, cwd, rules, state, run = runGit, timeoutMs = GIT_TIMEOUT_MS }) {
  if (!rules?.length) return null;
  const collected = await collect({ command, cwd, run, timeoutMs });
  if (!collected) return null;
  const verdict = decide(rules, collected.files, collected.kind, state);
  remember(state, verdict);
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

const ids = (value) => new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);

/** What a hook process remembered, kept beside the rules file, since a Codex
 *  hook is a new process every time: `{ paused, shown }`. An older bare list
 *  of ids reads as both. */
export function stateFromFile(path, read = readFileSync) {
  try {
    const saved = JSON.parse(read(path, "utf8"));
    if (Array.isArray(saved)) return { paused: ids(saved), shown: ids(saved) };
    return { paused: ids(saved?.paused), shown: ids(saved?.shown) };
  } catch {
    return emptyState();
  }
}

function saveState(path, state) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ paused: [...state.paused], shown: [...state.shown] }));
  renameSync(temporary, path);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Run `body` holding the lock file `path`, made with O_EXCL so it works
 *  across processes. Waits up to `waitMs`, takes over a lock older than
 *  `staleMs` (its check died), and throws when it cannot get it in time. */
export async function withLock(path, body, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      closeSync(openSync(path, "wx"));
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    let age = 0;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (age > staleMs) {
      try {
        unlinkSync(path);
      } catch {
        // Another check took it over first.
      }
      continue;
    }
    if (Date.now() >= deadline) throw new Error("another team rules check on this chat did not finish");
    await sleep(15);
  }
  try {
    return body();
  } finally {
    try {
      unlinkSync(path);
    } catch {
      // Gone already: nothing to release.
    }
  }
}

/** `check` for a hook that runs outside the sidecar (Codex, OpenCode): the
 *  rules come from the file `BRIDGE_COMMIT_RULES` names, and what it
 *  remembered is kept in `<file>.paused`. The git reads run first; the read
 *  of that state, the decision and its update hold `<file>.lock`, so two
 *  hooks at once never both pause for one rule or drop each other's ids. */
export async function checkWithFile({ command, cwd, rulesPath, run = runGit, timeoutMs = GIT_TIMEOUT_MS, lock = {} }) {
  if (typeof rulesPath !== "string" || !rulesPath) return null;
  const rules = rulesFromFile(rulesPath);
  if (!rules.length) return null;
  const collected = await collect({ command, cwd, run, timeoutMs });
  if (!collected) return null;
  return withLock(`${rulesPath}.lock`, () => {
    const statePath = `${rulesPath}.paused`;
    const state = stateFromFile(statePath);
    const verdict = decide(rules, collected.files, collected.kind, state);
    if (remember(state, verdict)) saveState(statePath, state);
    return verdict;
  }, lock);
}

/** The rules Bridge last sent, and the PreToolUse hook that applies them. */
export function createCommitRules({ run = runGit, timeoutMs = GIT_TIMEOUT_MS, log = (message) => process.stderr.write(`${message}\n`) } = {}) {
  let rules = [];
  // What this sidecar paused for and showed. Lives as long as the process: a
  // relaunched chat may pause once more.
  const state = emptyState();
  async function commitRulesPreToolUse(input = {}) {
    try {
      if (!rules.length || input.tool_name !== "Bash") return { continue: true };
      const verdict = await check({ command: input.tool_input?.command, cwd: input.cwd, rules, state, run, timeoutMs });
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
