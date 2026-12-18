import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export function claudeConfigPaths(env = process.env, home = homedir()) {
  return [
    join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"),
    join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), ".config.json"),
  ];
}

function trustRecords(paths, readFile) {
  for (const path of paths) {
    let text;
    try {
      text = readFile(path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      return null;
    }
    try {
      const projects = JSON.parse(text)?.projects;
      return projects && typeof projects === "object" ? projects : null;
    } catch {
      return null;
    }
  }
  return null;
}

function* lineage(dir) {
  let current = dir;
  while (true) {
    yield current;
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function mainCheckout(dir, readFile = readFileSync) {
  for (const folder of lineage(dir)) {
    let dotGit;
    try {
      dotGit = readFile(join(folder, ".git"), "utf8");
    } catch (error) {
      if (error?.code === "EISDIR") return null;
      continue;
    }
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(dotGit)?.[1];
    if (!gitdir) return null;
    const worktreeGitDir = resolve(folder, gitdir);
    let common;
    try {
      common = readFile(join(worktreeGitDir, "commondir"), "utf8").trim();
    } catch {
      return null;
    }
    const commonDir = resolve(worktreeGitDir, common);
    return basename(commonDir) === ".git" ? dirname(commonDir) : null;
  }
  return null;
}

export function isTrustedFolder(cwd, { env = process.env, home = homedir(), readFile = readFileSync, realpath = realpathSync.native } = {}) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return false;
  const projects = trustRecords(claudeConfigPaths(env, home), readFile);
  if (!projects) return false;
  const folders = new Set([resolve(cwd)]);
  try {
    folders.add(realpath(cwd));
  } catch {}
  for (const folder of [...folders]) {
    const main = mainCheckout(folder, readFile);
    if (main) folders.add(main);
  }
  return [...folders].some(folder =>
    [...lineage(folder)].some(dir => projects[dir.normalize("NFC")]?.hasTrustDialogAccepted === true));
}
