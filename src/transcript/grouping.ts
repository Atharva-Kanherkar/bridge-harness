/**
 * Which reduced items share a row, and which stand alone.
 *
 * The transcript used to fold *consecutive* tool calls, which reads well for
 * an agent that emits its tool calls back to back and falls apart for one that
 * opens a fresh thought between every pair of them: a hundred-step turn became
 * a hundred one-call groups with a hundred thoughts wedged between them, and
 * the reader lost the turn entirely.
 *
 * So the run, not the adjacency, is the unit. Within one turn every tool call
 * belongs to the same group, thoughts that fall inside the run travel with it,
 * and anything a reader has to read or answer — prose, an approval, an error —
 * closes the group and stands on its own, because rearranging narrative order
 * would destroy the one thing a transcript is for.
 *
 * Pure and React-free, so the rules are testable as data.
 */

import type { ConversationItem, ConversationItemType } from "./item";
import { isHtmlRenderItem } from "./htmlRender";
import { isOutgoingItem } from "./outgoing";
import { agentSharingApprovalId } from "./agentArtifactChange";
import { orgChangeApprovalId } from "./orgChange";
import { isPersonalAppItem } from "./personalApp";
import { isThemeDraftItem } from "./themeDraft";
import { isShellRunItem } from "./shellRun";
import { cloudSetupRun } from "./cloudSetup";

/** One top-level entry of the transcript. */
export type Rendered =
  | { kind: "item"; key: string; item: ConversationItem }
  /** A turn's tool work, with the thoughts that fell inside it, in order. */
  | { kind: "group"; key: string; items: ConversationItem[] }
  | { kind: "raw-group"; key: string; items: ConversationItem[] };

/** The rows a group is made of. */
const TOOL_TYPES = new Set<ConversationItemType>(["activity", "diff", "artifact"]);

/**
 * The rows that travel with a run rather than interrupting it: a thought, and
 * a plan update. Both are the model narrating work in progress; neither is
 * something the reader has to act on, and letting either close a group is what
 * shattered a long turn into confetti.
 */
const HELD_TYPES = new Set<ConversationItemType>(["reasoning", "plan"]);

export function isToolItem(item: ConversationItem): boolean {
  return TOOL_TYPES.has(item.type);
}

/** Who answers a permission on the person's standing say-so, not in the moment. */
const STANDING_ACTORS: ReadonlySet<string> = new Set(["policy", "workflow"]);

/**
 * The states of a standing answer that let the call go ahead: born settling
 * (`live_turn.rs` stamps it before anyone can see it), then allowed once or for
 * the session.
 */
const ALLOWING_STATES: ReadonlySet<string> = new Set(["settling", "allowed_once", "allowed_for_session"]);

/**
 * A permission Bridge granted on its own, because a setting or a workflow had
 * already answered it.
 *
 * It is not news: the person decided when they turned auto-approve on, and the
 * call's own row already says what ran. Claude and Codex in Full access never
 * ask at all; ACP agents ask before nearly every call, so drawing the answer
 * put a card between every command and broke the run into one group per call.
 * Anything a person still has to see keeps its card: an open ask, a human
 * answer, a refusal, a decision that could not be delivered.
 */
export function isStandingApproval(item: ConversationItem): boolean {
  if (item.type !== "permission") return false;
  const actor = item.data.resolvedBy;
  return typeof actor === "string" && STANDING_ACTORS.has(actor) && ALLOWING_STATES.has(item.status ?? "");
}

/** Stable across re-renders, across the live-to-durable merge, and across the
 *  moment the run finishes: the identity of the call that opened it. */
function groupKey(first: ConversationItem, used: Set<string>): string {
  let key = `group:${first.identity ?? first.key}`;
  if (used.has(key)) key = `group:key:${first.key}`;
  for (let copy = 2; used.has(key); copy += 1) key = `group:key:${first.key}:${copy}`;
  used.add(key);
  return key;
}

/** Keyed by identity, which live and durable twins share, so the forest swap never remounts a row. */
function rowKey(item: ConversationItem, used: Set<string>): string {
  let key = `row:${item.identity ?? item.key}`;
  if (used.has(key)) key = `row:key:${item.key}`;
  for (let copy = 2; used.has(key); copy += 1) key = `row:key:${item.key}:${copy}`;
  used.add(key);
  return key;
}

/**
 * Consecutive thoughts, as one row.
 *
 * A provider that opens a new reasoning item per paragraph would otherwise
 * stack a card per paragraph at the top level. Rebuilt rather than mutated:
 * these items are the memoized output of the reducer and writing through them
 * would edit a projection two other callers are holding.
 */
function coalesceThoughts(items: ConversationItem[]): ConversationItem[] {
  const out: ConversationItem[] = [];
  for (const item of items) {
    const prior = out[out.length - 1];
    if (item.type !== "reasoning" || prior?.type !== "reasoning") {
      out.push(item);
      continue;
    }
    out[out.length - 1] = {
      ...prior,
      text: prior.text ? `${prior.text}\n${item.text}` : item.text,
      status: item.status === "streaming" || prior.status === "streaming" ? "streaming" : "completed",
      data: { ...prior.data, ...item.data },
    };
  }
  return out;
}

/**
 * One turn numbering across a merged list.
 *
 * The transcript draws two projections at once: durable rows off the forest
 * and live rows off the event window, merged row by row. Each was reduced on
 * its own and each counted turns from its own start — the forest from the
 * first message of the session, the live window from wherever it opened — so
 * mid-turn the same real turn carries two different indices, and the walk
 * below, which closes a group whenever the turn changes, splits the run at the
 * seam. The seam then moves on every forest poll, as more of the turn goes
 * durable, which is what made a settled run come apart while the reader
 * watched.
 *
 * So the merged list is re-stamped from the one boundary both projections can
 * see: a user message opens a turn, and belongs to the turn it opens. Rows
 * ahead of the first user message keep turn 0, the index the reducer gives
 * them. Turn markers are deliberately not consulted — they are live-only, and
 * that asymmetry is the whole defect.
 *
 * The reducer keeps its own stamp because it is the right answer for a single
 * projection: it can see a marker-only boundary that no user message
 * separates, and the live-versus-durable parity assertion in the golden test
 * is written against it. This is the merge's answer, and it only has to hold
 * for a list the merge produced.
 *
 * Rows whose turn does not change are returned as they were, so a re-stamp
 * never invalidates a memo signature it did not need to.
 */
export function alignTurns(items: ConversationItem[]): ConversationItem[] {
  let turn = 0;
  return items.map((item) => {
    if (item.type === "message" && item.role === "user") turn += 1;
    return item.turn === turn ? item : { ...item, turn };
  });
}

/**
 * Fold a turn's tool work into one group each, leaving everything else where
 * the reducer put it.
 *
 * The walk holds two things: the open group, and the rows *held* since its
 * last tool call. A further tool call means those held rows fell inside the
 * run, so they join the group's timeline; anything else means the run is over,
 * so they flush as top-level rows behind it.
 */
export function groupItems(items: ConversationItem[]): Rendered[] {
  const out: Rendered[] = [];
  const raw = walkGroups(items, 0, out, new Set(), []);
  if (raw.length) out.push({ kind: "raw-group", key: "raw-provider-events", items: raw });
  return out;
}

/**
 * Where a walk was clean: input index `at` opened a new turn, and the first
 * `out` rows were already final. Groups never cross a turn, so a walk resumed
 * here from an empty group yields what the whole walk would have.
 */
interface Seam {
  at: number;
  out: number;
}

/**
 * The walk behind `groupItems`, from input index `from`, appending to `out`
 * and `used` as they stood there. Returns the raw rows it set aside and
 * records a seam at every turn change it closes on.
 */
function walkGroups(items: ConversationItem[], from: number, out: Rendered[], used: Set<string>, seams: Seam[]): ConversationItem[] {
  const rawItems: ConversationItem[] = [];
  let group: ConversationItem[] | null = null;
  let held: ConversationItem[] = [];
  let turn: number | undefined;
  const pushItem = (item: ConversationItem) => out.push({ kind: "item", key: rowKey(item, used), item });

  const flushHeld = () => {
    for (const item of coalesceThoughts(held)) pushItem(item);
    held = [];
  };
  const closeGroup = () => {
    if (group) out.push({ kind: "group", key: groupKey(group[0], used), items: group });
    group = null;
    // After the group, never before it: these arrived once its last call had.
    flushHeld();
  };

  for (let index = from; index < items.length; index += 1) {
    const item = items[index];
    if (item.type === "raw") {
      rawItems.push(item);
      continue;
    }
    // No row, and no seam: the run it fell inside carries on past it.
    if (isStandingApproval(item)) continue;
    // A turn is the outer bound of a run. Work from two turns is two runs
    // however few rows separate them.
    if (turn !== undefined && item.turn !== turn) {
      closeGroup();
      seams.push({ at: index, out: out.length });
    }
    turn = item.turn;

    // A model change and a stale base are milestones, not activity: a group of
    // one labeled "Used tools" is how a reload made either read as a glitch.
    // The switch is a normalized item type, so grouping keys off `type` —
    // never off a payload field.
    if (item.data.staleBase === true || item.type === "model-change") {
      closeGroup();
      pushItem(item);
      continue;
    }

    if (item.type === "auto-plan") {
      closeGroup();
      pushItem(item);
      continue;
    }

    // A visual reply or a drafted message is something to read, like prose:
    // it closes the run and stands on its own, whatever state it is in. A
    // command the person ran with `!` is theirs, not the agent's, so it never
    // joins the agent's run either. Nor does a sharing or organization change
    // waiting for the person's approval.
    if (
      isHtmlRenderItem(item) ||
      isOutgoingItem(item) ||
      isPersonalAppItem(item) ||
      isThemeDraftItem(item) ||
      isShellRunItem(item) ||
      cloudSetupRun(item) !== undefined ||
      agentSharingApprovalId(item) !== undefined ||
      orgChangeApprovalId(item) !== undefined
    ) {
      closeGroup();
      pushItem(item);
      continue;
    }

    if (isToolItem(item)) {
      if (group) {
        group.push(...held, item);
        held = [];
      } else {
        // Nothing held here belongs to the run: it came before the first call.
        flushHeld();
        group = [item];
      }
      continue;
    }

    if (HELD_TYPES.has(item.type)) {
      held.push(item);
      continue;
    }

    closeGroup();
    pushItem(item);
  }

  closeGroup();
  return rawItems;
}

/** `groupItems`, kept for one list as it grows: see `createGrouper`. */
export interface Grouper {
  group(items: ConversationItem[]): Rendered[];
}

/**
 * `groupItems` for a list that changes at its end.
 *
 * While an agent streams, only the open turn's rows are new: the settled turns
 * before it arrive as the same objects batch after batch. Those turns keep the
 * rows they were given, and the walk restarts at the last turn seam before
 * the first row that changed. The output equals `groupItems` on the same list;
 * a list with raw provider rows, whose group trails the output, is walked whole.
 */
export function createGrouper(): Grouper {
  let lastIn: ConversationItem[] | undefined;
  let lastOut: Rendered[] = [];
  let seams: Seam[] = [];
  let used = new Set<string>();
  let hadRaw = false;
  return {
    group(items) {
      if (items === lastIn) return lastOut;
      let cut: Seam = { at: 0, out: 0 };
      if (lastIn && !hadRaw) {
        const shared = Math.min(items.length, lastIn.length);
        let same = 0;
        while (same < shared && items[same] === lastIn[same]) same += 1;
        // A seam is reusable when its own row and every row before it are
        // unchanged: the turn change it records is then still there.
        let keep = 0;
        while (keep < seams.length && seams[keep].at < same) keep += 1;
        if (keep) cut = seams[keep - 1];
        seams.length = keep;
      } else {
        seams = [];
      }
      if (cut.out === 0) used = new Set();
      else for (let index = cut.out; index < lastOut.length; index += 1) used.delete(lastOut[index].key);
      const out = lastOut.slice(0, cut.out);
      const raw = walkGroups(items, cut.at, out, used, seams);
      hadRaw = raw.length > 0;
      if (hadRaw) out.push({ kind: "raw-group", key: "raw-provider-events", items: raw });
      lastIn = items;
      lastOut = out;
      return out;
    },
  };
}
