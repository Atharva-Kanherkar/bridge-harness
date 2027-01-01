/** What the setup card says, worked out from how far the setup is. No React in here. */
import { COMPUTER_PARTS, isOver, SETUP_ORDER, type SetupNeed, type SetupProgress, type SetupStep } from "../../../../shared/cloud-projects/setup-progress";
import { CLOUD_AGENTS } from "../../../../shared/cloud-projects/agents";
import { toolCallDisplay, type ConversationItem } from "../../../conversation";

/** `paused`: begun, and waiting for the person or for an earlier step. */
export type Mark = "idle" | "running" | "paused" | "needed" | "done" | "stopped";

export interface SetupRowView {
  step: SetupStep;
  mark: Mark;
  /** What it does right now, while there is something to say. */
  words: string;
  /** How long it took, or how it went. */
  note: string;
}

const count = (number: number, one: string) => `${number} ${one}${number === 1 ? "" : "s"}`;

/** "3 min" from a minute on, "16 sec" before. */
export function spell(ms: number): { number: number; unit: string } {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return seconds < 60 ? { number: seconds, unit: "sec" } : { number: Math.floor(seconds / 60), unit: "min" };
}
const time = (ms: number) => { const { number, unit } = spell(ms); return `${number} ${unit}`; };

const openNeeds = ({ needs }: SetupProgress): SetupNeed[] => needs.filter(need => need.state === "open");
/** The person has to give something before the setup can end. */
export const isHeldUp = (progress: SetupProgress): boolean => progress.signIn !== null || openNeeds(progress).some(need => !need.optional);

/** "1 key and 2 websites" */
function asked(needs: readonly SetupNeed[]): string {
  const of = (kind: SetupNeed["kind"]) => needs.filter(need => need.kind === kind).length;
  return [[of("key"), "key"] as const, [of("site"), "website"] as const].filter(([number]) => number > 0).map(([number, one]) => count(number, one)).join(" and ");
}

function needsRow(progress: SetupProgress): Omit<SetupRowView, "step"> {
  const { needs, signIn } = progress;
  const open = openNeeds(progress);
  if (!isOver(progress)) {
    if (signIn) return { mark: "needed", words: `Sign in to ${CLOUD_AGENTS[signIn].name}`, note: "" };
    if (open.length > 0) return { mark: "needed", words: asked(open), note: open.some(need => !need.optional) ? "" : "Optional" };
  }
  if (needs.length > 0) return { mark: "done", words: asked(needs), note: needs.every(need => need.state === "given") ? "Given" : needs.some(need => need.state === "given") ? "Partly" : needs.every(need => need.state === "refused") ? "Skipped" : "Not given" };
  const later = SETUP_ORDER.indexOf(progress.now) > SETUP_ORDER.indexOf("needs");
  return { mark: later ? "done" : "idle", words: "", note: later ? "None" : "" };
}

/** The six rows, `since` milliseconds after the setup last said something. */
export function setupRows(progress: SetupProgress, since: number): SetupRowView[] {
  const over = isOver(progress);
  const at = SETUP_ORDER.indexOf(progress.now);
  return SETUP_ORDER.map((step, index) => {
    if (step === "needs") return { step, ...needsRow(progress) };
    const begun = progress.steps[step];
    if (!begun) return { step, mark: "idle", words: "", note: "" };
    const current = step === progress.now;
    const mark: Mark = progress.state === "ready" ? "done"
      : over ? current ? "stopped" : index < at ? "done" : "idle"
      : current ? progress.state === "working" ? "running" : "paused"
      : index < at ? "done" : "paused";
    return { step, mark, words: begun.words, note: time(begun.ms + (mark === "running" ? since : 0)) };
  });
}

/** The time the setup itself took, without the waiting. */
export const spent = (progress: SetupProgress, since: number): number =>
  Object.values(progress.steps).reduce((sum, { ms }) => sum + ms, 0) + (progress.state === "working" ? since : 0);

/** What stands in the place of the time when that is not the news. */
export function headline(progress: SetupProgress): string | null {
  switch (progress.state) {
    case "ready": return "Ready";
    case "failed": return "Not ready";
    case "stopped": return "Stopped";
    case "waiting": return "Needs you";
    default: return isHeldUp(progress) ? "Needs you" : null;
  }
}

/** The step whose window is up when the person has not picked one. */
export const shownStep = (progress: SetupProgress): SetupStep => (!isOver(progress) && isHeldUp(progress) ? "needs" : progress.now);

/** How many parts of the computer are there already. */
export function computerParts({ steps, now }: SetupProgress): number {
  const at = COMPUTER_PARTS.findIndex(part => part === steps.computer?.words);
  return now === "computer" && at >= 0 ? at : COMPUTER_PARTS.length;
}

export interface TerminalLine {
  tone: "command" | "output" | "good" | "bad";
  text: string;
}

/** What an agent runs to talk to Bridge says nothing about the project. */
const ASIDE = /^\s*bridge (step|need-key|need-site|save-setup)\b(?:"(?:\\.|[^"\\])*"|'[^']*'|[^"'&;|\n])*(?:&&|;|\n|$)\s*/;
function command(call: ConversationItem): string {
  const { command: typed, done, target } = toolCallDisplay(call);
  if (typed === undefined) return target ? `${done} ${target}` : "";
  let text = typed;
  while (ASIDE.test(text)) text = text.replace(ASIDE, "");
  return text.trim();
}
/** Escape codes that color a terminal. */
// oxlint-disable-next-line no-control-regex -- terminal output is made of them
const ESCAPES = /\u001b\[[0-9;?]*[A-Za-z]/g;
const filled = (text: string) => text.replace(ESCAPES, "").split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);

export const isBuild = (call: ConversationItem): boolean => call.title === "bridge build";
const OUTPUT_LINES = 2;
const LINES = 60;

/** The calls of a step as a terminal shows them: the command, and the end of what it printed. */
export function terminal(calls: readonly ConversationItem[], script: string | undefined): TerminalLine[] {
  const newest = calls.filter(isBuild).at(-1);
  return calls.flatMap((call): TerminalLine[] => {
    const text = isBuild(call) ? "" : command(call);
    if (!text && !isBuild(call)) return [];
    const typed = isBuild(call)
      ? call === newest ? filled(script ?? "").filter(line => !line.startsWith("#")) : ["bash install.sh"]
      : [filled(text)[0] ?? text];
    const { status, output } = toolCallDisplay(call);
    const ended = status === "completed" || status === "failed";
    const printed = ended ? filled(output ?? call.text).slice(-OUTPUT_LINES) : [];
    const last = printed.length - 1;
    return [
      ...typed.map(line => ({ tone: "command" as const, text: line })),
      ...printed.map((line, at) => ({ tone: status === "failed" ? "bad" as const : at === last ? "good" as const : "output" as const, text: line })),
    ];
  }).slice(-LINES);
}

/** What the agent read, by name. */
export function readFiles(calls: readonly ConversationItem[]): string[] {
  return calls.map(call => {
    const { command: typed, path, target } = toolCallDisplay(call);
    return typed === undefined ? path?.split("/project/").pop() ?? target ?? "" : filled(command(call))[0] ?? "";
  }).filter(Boolean).slice(-LINES);
}

/** What a project is made of, by the files that say so. */
const MADE_OF: readonly (readonly [RegExp, string])[] = [
  [/\bpackage\.json\b/, "Node"], [/\bgo\.mod\b/, "Go"], [/\bCargo\.toml\b/, "Rust"], [/\b(pyproject\.toml|requirements[\w-]*\.txt)\b/, "Python"],
  [/\b(pom\.xml|build\.gradle)\b/, "Java"], [/\bGemfile\b/, "Ruby"], [/\bcomposer\.json\b/, "PHP"], [/\b(Dockerfile|(docker-)?compose\.ya?ml)\b/, "Containers"],
];
export function madeOf(calls: readonly ConversationItem[]): string[] {
  const text = calls.map(call => { const { command: typed, path, target } = toolCallDisplay(call); return typed ?? path ?? target ?? ""; }).join("\n");
  return MADE_OF.filter(([file]) => file.test(text)).map(([, name]) => name);
}

export interface RanRow { key: string; text: string; note: string; failed: boolean }
/** Everything a step ran, for a person who wants to look. */
export function ran(calls: readonly ConversationItem[]): RanRow[] {
  return calls.flatMap(call => {
    const { intent, status, durationMs } = toolCallDisplay(call);
    const text = isBuild(call) ? "Run the install script on a new computer" : call.type === "delegation" ? call.title : command(call) && (intent ?? filled(command(call))[0]);
    return text ? [{ key: call.key, text, note: durationMs === undefined ? "" : durationMs < 1_000 ? "under 1 sec" : time(durationMs), failed: status === "failed" }] : [];
  });
}
