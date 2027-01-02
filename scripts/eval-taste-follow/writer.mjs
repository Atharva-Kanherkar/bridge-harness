// Asks the rule writer for the rule it makes of a case's correction. Its
// prompt is read from the Rust source, of this tree or of any commit, so two
// versions can be compared without a build.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const CORE = "src-tauri/bridge-core/src";

/** The string literal that follows `marker` in Rust source, as Rust reads it. */
export function rustLiteral(source, marker) {
  const at = source.indexOf(marker);
  if (at < 0) throw new Error(`${marker} is not in the source`);
  const from = source.indexOf('"', at + marker.length) + 1;
  let end = from;
  while (source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
  return source.slice(from, end).replace(/\\(?:\r?\n\s*|(.))/g, (_, sign) => (sign === undefined ? "" : sign === "n" ? "\n" : sign));
}

export async function writerPrompt(root, commit) {
  const read = async file => (commit ? (await run("git", ["-C", root, "show", `${commit}:${CORE}/${file}`], { maxBuffer: 64 * 1024 * 1024 })).stdout : readFileSync(join(root, CORE, file), "utf8"));
  const [extraction, corrections] = await Promise.all([read("memory_extraction.rs"), read("taste/corrections.rs")]);
  return rustLiteral(extraction, "pub fn extraction_instructions() -> String {") + rustLiteral(corrections, "pub const INSTRUCTIONS: &str =");
}

/** The first rule in the writer's answer, or null when it saw no correction. */
export function ruleIn(answer) {
  const block = answer.split("```bridge-taste-corrections").at(-1);
  if (block === answer) return null;
  try { return JSON.parse(block.split("```")[0])[0]?.rule?.trim() || null; } catch { return null; }
}

export async function writeRule({ prompt, item, model, cwd }) {
  const digest = `Project: acme/storefront\n\nConversation:\n[e1] user: next one please\n[e2] assistant: ${item.said}\n[e3] user: ${item.correction}`;
  const child = run("claude", ["-p", "--model", model, "--system-prompt", prompt, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"], { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 240_000 });
  child.child.stdin.end(digest);
  return ruleIn((await child).stdout);
}
