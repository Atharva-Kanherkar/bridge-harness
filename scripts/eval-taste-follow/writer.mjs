// Makes a rule of a case's correction the way Bridge does: the writer, the
// gate, then the check. The prompts are read from the Rust source, of this
// tree or of any commit, so two versions can be compared without a build.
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

/** What one commit's Bridge, or this tree's, makes and checks a rule with. */
export async function writerOf(root, commit) {
  const read = async file => (commit ? (await run("git", ["-C", root, "show", `${commit}:${CORE}/${file}`], { maxBuffer: 64 * 1024 * 1024 })).stdout : readFileSync(join(root, CORE, file), "utf8"));
  const [extraction, corrections, learn] = await Promise.all([read("memory_extraction.rs"), read("taste/corrections.rs"), read("taste/learn.rs")]);
  const number = (source, name) => Number(source.match(new RegExp(`const ${name}: usize = ([\\d_]+);`))[1].replaceAll("_", ""));
  return {
    write: rustLiteral(extraction, "pub fn extraction_instructions() -> String {") + rustLiteral(corrections, "pub const INSTRUCTIONS: &str ="),
    check: rustLiteral(corrections, "pub const CHECK_INSTRUCTIONS: &str ="),
    maxRule: number(learn, "MAX_RULE_CHARS"), maxMessage: number(corrections, "MAX_MESSAGE_CHARS"),
  };
}

/** The JSON array in the answer's last block tagged `tag`, or null. */
function block(answer, tag) {
  const after = answer.split(`\`\`\`${tag}`).at(-1);
  if (after === answer) return null;
  try { const list = JSON.parse(after.split("```")[0]); return Array.isArray(list) ? list : null; } catch { return null; }
}

const squeeze = text => String(text ?? "").trim().split(/\s+/).join(" ");

/** The first correction in the writer's answer, or null when it saw none. */
export function correctionIn(answer) {
  const first = block(answer, "bridge-taste-corrections")?.[0];
  return first?.rule?.trim() ? { entry: String(first.entry).replace(/[[\]\s]/g, ""), quote: squeeze(first.quote), rule: squeeze(first.rule) } : null;
}

/**
 * Bridge's gate (`accept` in corrections.rs): the quote is the person's own
 * words, and the rule is not too long. The invented corrections hold no quoted
 * text, secrets or private subjects, so those parts of it are not here.
 */
export function passesGate({ entry, quote, rule }, message, { maxRule, maxMessage }) {
  return entry === "e3" && message.length <= maxMessage && quote.split(" ").filter(word => /[\p{L}\p{N}]/u.test(word)).length >= 2 && squeeze(message).includes(quote) && rule.length <= maxRule;
}

/** What the check is asked about one rule, as `to_check` words it. */
export const question = (said, message, rule, ends) => `[1]\nAssistant had said: ${squeeze(said)}\nUser replied: ${squeeze(message)}\nRule: ${squeeze(rule)}\n${ends ? `Ends the saved rule: ${squeeze(ends)}\n` : ""}`;

/** Whether the check's answer passes the one rule it was asked about. */
export const passesCheck = answer => block(answer, "bridge-taste-check")?.includes(1) ?? false;

export async function ask({ prompt, text, model, cwd }) {
  const child = run("claude", ["-p", "--model", model, "--system-prompt", prompt, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence"], { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 240_000 });
  child.child.stdin.end(text);
  return (await child).stdout;
}

/**
 * The rule Bridge makes of a case's correction, and whether it `applies`: one
 * the gate refuses or the check does not pass reaches no chat. Null when the
 * writer saw no correction.
 */
export async function writeRule({ writer, item, model, cwd }) {
  const digest = `Project: acme/storefront\n\nConversation:\n[e1] user: next one please\n[e2] assistant: ${item.said}\n[e3] user: ${item.correction}`;
  const found = correctionIn(await ask({ prompt: writer.write, text: digest, model, cwd }));
  if (!found) return null;
  const applies = passesGate(found, item.correction, writer) && passesCheck(await ask({ prompt: writer.check, text: question(item.said, item.correction, found.rule), model, cwd }));
  return { ...found, applies };
}
