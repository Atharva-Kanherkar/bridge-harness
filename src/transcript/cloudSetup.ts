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

import { isOver, type SetupProgress, type SetupStep } from "../../shared/cloud-projects/setup-progress";
import { toolCallDisplay } from "../conversation";
import { itemIdentity, subagentSource, type ConversationItem, type ConversationItemType } from "./item";

export interface SetupRun {
  progress: SetupProgress;
  /** What the agent ran, read and changed in each step, in order. */
  calls: Partial<Record<SetupStep, ConversationItem[]>>;
}

/** Work of the agent that the card stands for. */
const WORK: ReadonlySet<ConversationItemType> = new Set(["activity", "diff", "artifact", "reasoning", "plan", "delegation", "context-compacted"]);
/** How an agent's own command says where it is. It is on the computer before Bridge has read it. */
const REPORTED = /\bbridge step (install|test)\b/;

const progressOf = (item: ConversationItem) => item.type === "activity" ? item.data.cloudSetup as SetupProgress | undefined : undefined;

/** The setup a row stands for. */
export function cloudSetupRun(item: Pick<ConversationItem, "data">): SetupRun | undefined {
  return item.data.cloudSetupRun as SetupRun | undefined;
}

/** Whether the setup waits for words of the person, not for a key, a website or a sign-in. */
export const wantsWords = ({ state, signIn, needs }: SetupProgress): boolean =>
  state === "waiting" && !signIn && !needs.some(need => need.state === "open" && !need.optional);

const isPrompt = (item: ConversationItem) => item.type === "message" && item.role === "user";
/** The agent's own words. Those of a helper it started belong to the work. */
const isReply = (item: ConversationItem) => item.type === "message" && item.role !== "user" && !subagentSource(item);
const isWork = (item: ConversationItem) => WORK.has(item.type) || (item.type === "message" && !isPrompt(item) && !isReply(item));

interface Span { from: number; to: number; progress: SetupProgress }

/** Where each setup begins and ends: from the message that asked for it until it is over. */
function spans(items: readonly ConversationItem[]): Span[] {
  const found: Span[] = [];
  let open: Span | undefined;
  let prompt = 0;
  items.forEach((item, at) => {
    if (isPrompt(item)) {
      prompt = at;
      if (open && isOver(open.progress)) open = undefined;
    }
    const progress = progressOf(item);
    if (progress && open) open.progress = progress;
    else if (progress) found.push(open = { from: prompt, to: at, progress });
    if (open) open.to = at;
  });
  return found;
}

/**
 * The words that stay outside the card: the last ones once the agent is done or
 * asks something, and around each message the person sent meanwhile, what it
 * answers and the answer to it.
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
  const last = isOver(progress) || wantsWords(progress) ? items.filter(isReply).at(-1) : undefined;
  return last ? kept.add(last) : kept;
}

function fold(items: readonly ConversationItem[], progress: SetupProgress): ConversationItem[] {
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
    else if (item.type === "activity" || item.type === "diff") {
      step = (REPORTED.exec(toolCallDisplay(item).command ?? "")?.[1] as SetupStep | undefined) ?? step;
      (calls[step] ??= []).push(item);
    }
  }
  const [first] = held;
  const identity = `cloud-setup:${itemIdentity(first)}`;
  const card: ConversationItem = {
    key: identity,
    identity,
    type: "activity",
    // Every frame restamps the row it lands on, so the newest stamp says whether anything in here moved.
    eventId: Math.max(...held.map(item => item.eventId)),
    status: isOver(progress) ? "completed" : "inProgress",
    title: "Cloud setup",
    text: "",
    data: { cloudSetupRun: { progress, calls } satisfies SetupRun },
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
    out.push(...items.slice(next, span.from), ...fold(items.slice(span.from, span.to + 1), span.progress));
    next = span.to + 1;
  }
  return [...out, ...items.slice(next)];
}
