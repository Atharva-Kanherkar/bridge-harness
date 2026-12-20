import type { ConversationItem, ConversationItemType } from "./item";
import { isHtmlRenderItem } from "./htmlRender";
import { isOutgoingItem } from "./outgoing";
import { agentSharingApprovalId } from "./agentArtifactChange";
import { isPersonalAppItem } from "./personalApp";
import { isShellRunItem } from "./shellRun";

export type Rendered =
  | { kind: "item"; key: string; item: ConversationItem }
  | { kind: "group"; key: string; items: ConversationItem[] }
  | { kind: "raw-group"; key: string; items: ConversationItem[] };

const TOOL_TYPES = new Set<ConversationItemType>(["activity", "diff", "artifact"]);

const HELD_TYPES = new Set<ConversationItemType>(["reasoning", "plan"]);

export function isToolItem(item: ConversationItem): boolean {
  return TOOL_TYPES.has(item.type);
}

const STANDING_ACTORS: ReadonlySet<string> = new Set(["policy", "workflow"]);

const ALLOWING_STATES: ReadonlySet<string> = new Set(["settling", "allowed_once", "allowed_for_session"]);

export function isStandingApproval(item: ConversationItem): boolean {
  if (item.type !== "permission") return false;
  const actor = item.data.resolvedBy;
  return typeof actor === "string" && STANDING_ACTORS.has(actor) && ALLOWING_STATES.has(item.status ?? "");
}

function groupKey(first: ConversationItem, used: Set<string>): string {
  let key = `group:${first.identity ?? first.key}`;
  if (used.has(key)) key = `group:key:${first.key}`;
  for (let copy = 2; used.has(key); copy += 1) key = `group:key:${first.key}:${copy}`;
  used.add(key);
  return key;
}

function rowKey(item: ConversationItem, used: Set<string>): string {
  let key = `row:${item.identity ?? item.key}`;
  if (used.has(key)) key = `row:key:${item.key}`;
  for (let copy = 2; used.has(key); copy += 1) key = `row:key:${item.key}:${copy}`;
  used.add(key);
  return key;
}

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

export function alignTurns(items: ConversationItem[]): ConversationItem[] {
  let turn = 0;
  return items.map((item) => {
    if (item.type === "message" && item.role === "user") turn += 1;
    return item.turn === turn ? item : { ...item, turn };
  });
}

export function groupItems(items: ConversationItem[]): Rendered[] {
  const out: Rendered[] = [];
  const rawItems: ConversationItem[] = [];
  let group: ConversationItem[] | null = null;
  let held: ConversationItem[] = [];
  let turn: number | undefined;
  const usedKeys = new Set<string>();
  const pushItem = (item: ConversationItem) => out.push({ kind: "item", key: rowKey(item, usedKeys), item });

  const flushHeld = () => {
    for (const item of coalesceThoughts(held)) pushItem(item);
    held = [];
  };
  const closeGroup = () => {
    if (group) out.push({ kind: "group", key: groupKey(group[0], usedKeys), items: group });
    group = null;
    flushHeld();
  };

  for (const item of items) {
    if (item.type === "raw") {
      rawItems.push(item);
      continue;
    }
    if (isStandingApproval(item)) continue;
    if (turn !== undefined && item.turn !== turn) closeGroup();
    turn = item.turn;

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

    if (isHtmlRenderItem(item) || isOutgoingItem(item) || isPersonalAppItem(item) || isShellRunItem(item) || agentSharingApprovalId(item) !== undefined) {
      closeGroup();
      pushItem(item);
      continue;
    }

    if (isToolItem(item)) {
      if (group) {
        group.push(...held, item);
        held = [];
      } else {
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

  if (rawItems.length) {
    out.push({ kind: "raw-group", key: "raw-provider-events", items: rawItems });
  }

  return out;
}
