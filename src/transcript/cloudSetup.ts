/**
 * The setup of a cloud project, drawn as one card of steps.
 *
 * The projects server writes how far the setup is into the chat, as tool rows
 * that carry a `SetupProgress`. Everything the agent did between two of them
 * belongs to the step that ran, so a run of them and the work among them
 * become one row here. What a person has to read stays a row of its own.
 *
 * Pure and React-free, so the rules are testable as data.
 */

import { isAgent } from "../../shared/cloud-projects/agents";
import { isOver, SETUP_ORDER, type SetupProgress, type SetupStep } from "../../shared/cloud-projects/setup-progress";
import { toolCallDisplay } from "../conversation";
import { itemIdentity, subagentSource, type ConversationItem, type ConversationItemType } from "./item";

export interface SetupRun {
  progress: SetupProgress;
  /** What the agent ran, read and changed in each step, in order. */
  calls: Partial<Record<SetupStep, ConversationItem[]>>;
  /** It was not saved, and the chat has gone on with something else. */
  left: boolean;
}

/** Work of the agent that the card stands for. */
const WORK: ReadonlySet<ConversationItemType> = new Set(["activity", "diff", "reasoning", "plan", "delegation", "context-compacted"]);
/** How an agent's own command says where it is. It is on the computer before Bridge has read it. */
const REPORTED = /\bbridge step (install|test)\b/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const STATES: ReadonlySet<unknown> = new Set<SetupProgress["state"]>(["working", "waiting", "ready", "failed", "stopped"]);
/** What a chat holds may come from a newer server, so a record that this app cannot draw is an ordinary row. */
function isProgress(value: unknown): value is SetupProgress {
  return isRecord(value) && typeof value.repo === "string" && typeof value.began === "number" && typeof value.at === "number" && STATES.has(value.state)
    && (SETUP_ORDER as unknown[]).includes(value.now)
    && isRecord(value.steps) && Object.values(value.steps).every(step => isRecord(step) && typeof step.ms === "number" && typeof step.words === "string")
    && Array.isArray(value.needs) && value.needs.every(need => isRecord(need) && typeof need.name === "string" && typeof need.state === "string")
    && (value.signIn === null || isAgent(value.signIn))
    && (value.specs === undefined || (isRecord(value.specs) && ["system", "cpus", "memoryGb", "diskGb"].every(key => /^(string|number)$/.test(typeof (value.specs as Record<string, unknown>)[key]))))
    && (value.script === undefined || typeof value.script === "string");
}
function progressOf({ type, data }: ConversationItem): SetupProgress | undefined {
  return type === "activity" && isProgress(data.cloudSetup) ? data.cloudSetup : undefined;
}

/** The runs this module made. What a chat itself claims to be one is not. */
const made = new WeakSet<object>();
/** The setup a row stands for. */
export function cloudSetupRun({ data }: Pick<ConversationItem, "data">): SetupRun | undefined {
  const run = data.cloudSetupRun;
  return isRecord(run) && made.has(run) ? run as unknown as SetupRun : undefined;
}

/** Whether the setup waits for words of the person, not for a key, a website or a sign-in. */
export const wantsWords = ({ state, signIn, needs }: SetupProgress): boolean =>
  state === "waiting" && !signIn && !needs.some(need => need.state === "open" && !need.optional);

const isPrompt = (item: ConversationItem) => item.type === "message" && item.role === "user";
/** The agent's own words. Those of a helper it started belong to the work. */
const isReply = (item: ConversationItem) => item.type === "message" && item.role !== "user" && !subagentSource(item);
const isWork = (item: ConversationItem) => WORK.has(item.type) || (item.type === "message" && !isPrompt(item) && !isReply(item));

interface Span { from: number; to: number; progress: SetupProgress; left: boolean }

/** Where each setup begins and ends: from the message that asked for it until it is over, or until the person writes about something else. */
function spans(items: readonly ConversationItem[]): Span[] {
  const found: Span[] = [];
  let open: Span | undefined;
  /** Ended without being saved. It goes on when it says something again. */
  let unsaved: Span | undefined;
  let prompt = 0;
  items.forEach((item, at) => {
    if (isPrompt(item)) {
      prompt = at;
      if (open && wantsWords(open.progress)) {
        unsaved = open;
        unsaved.left = true;
      }
      if (open && (open.left || isOver(open.progress))) open = undefined;
    }
    const progress = progressOf(item);
    if (progress && !open && unsaved?.progress.began === progress.began) open = unsaved;
    if (progress && open) Object.assign(open, { progress, left: false });
    else if (progress) found.push(open = { from: prompt, to: at, progress, left: false });
    if (open) open.to = at;
  });
  return found;
}

/**
 * The words that stay outside the card: the agent's last ones once it is done
 * or asks something, what Bridge adds after that, and around each message the
 * person sent meanwhile, what it answers and the answer to it.
 */
function spoken(items: readonly ConversationItem[], progress: SetupProgress): ReadonlySet<ConversationItem> {
  const replies = items.filter(item => !progressOf(item) && (isPrompt(item) || isWork(item) || isReply(item)));
  const kept = new Set<ConversationItem>();
  replies.forEach((item, at) => {
    if (!isPrompt(item) || at === 0) return;
    const before = replies[at - 1];
    const answer = replies.slice(at + 1).find(isReply);
    if (isReply(before)) kept.add(before);
    if (answer) kept.add(answer);
  });
  if (isOver(progress) || wantsWords(progress)) {
    const ended = items.reduce((last, item, at) => (progressOf(item) ? at : last), 0);
    for (const reply of [...items.slice(0, ended).filter(isReply).slice(-1), ...items.slice(ended).filter(isReply)]) kept.add(reply);
  }
  return kept;
}

function fold(items: readonly ConversationItem[], { progress, left }: Span): ConversationItem[] {
  const kept = spoken(items, progress);
  const calls: SetupRun["calls"] = {};
  const held: ConversationItem[] = [];
  const before: ConversationItem[] = [];
  const rest: ConversationItem[] = [];
  let step: SetupStep = "read";
  for (const item of items) {
    if (kept.has(item) || (!isWork(item) && !isReply(item))) {
      (held.length ? rest : before).push(item);
      continue;
    }
    held.push(item);
    const marker = progressOf(item);
    if (marker) step = marker.now === "computer" ? "read" : marker.now;
    else if (item.type === "activity" || item.type === "diff" || item.type === "delegation") {
      step = (REPORTED.exec(toolCallDisplay(item).command ?? "")?.[1] as SetupStep | undefined) ?? step;
      (calls[step] ??= []).push(item);
    }
  }
  const [first] = held;
  const run: SetupRun = { progress, calls, left };
  made.add(run);
  const identity = `cloud-setup:${itemIdentity(first)}`;
  const card: ConversationItem = {
    key: identity,
    identity,
    type: "activity",
    // Every frame restamps the row it lands on, so the newest stamp says whether anything in here moved.
    eventId: Math.max(...held.map(item => item.eventId)),
    status: left || isOver(progress) ? "completed" : "inProgress",
    title: "Cloud setup",
    text: "",
    data: { cloudSetupRun: run },
    sequence: first.sequence,
    turn: first.turn,
    createdAt: first.createdAt,
  };
  return [...before, card, ...rest];
}

/** The transcript with each setup as one row. Without one, the same list. */
export function foldCloudSetup(items: ConversationItem[]): ConversationItem[] {
  const found = spans(items);
  if (!found.length) return items;
  const out: ConversationItem[] = [];
  let next = 0;
  for (const span of found) {
    out.push(...items.slice(next, span.from), ...fold(items.slice(span.from, span.to + 1), span));
    next = span.to + 1;
  }
  return [...out, ...items.slice(next)];
}
