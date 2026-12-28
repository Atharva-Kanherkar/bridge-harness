import type { ChatDefaults, ChatToolSelection } from "./protocol/generated/protocol";
import type { ReplyTarget } from "./replyTo";

/** The choices made on the new-chat screen that wait with its unsent words. */
export interface NewChatChoices {
  overrides?: ChatDefaults;
  workspaceId: string | null;
  /** The chat this one continues; its brief is carried in when the chat is created. */
  carryFromSessionId?: string;
  toolSelection?: ChatToolSelection | null;
  autoMode?: boolean;
  /** The agent works on a cloud computer instead of here. */
  cloud?: boolean;
}

/** A draft as it is saved. Its images are saved apart; this names them, in order. */
export interface StoredDraft {
  text: string;
  imageIds: string[];
  replyTo?: ReplyTarget[];
  newChat?: NewChatChoices;
}

export const DRAFT_FILE_VERSION = 1;

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNothing = (value: unknown): value is string | null | undefined => value === undefined || value === null || isText(value);
const isFlagOrNothing = (value: unknown): value is boolean | null | undefined => value === undefined || value === null || typeof value === "boolean";
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** A list of replies; a file saved before passages could be cited together holds one. */
function parseReplies(value: unknown): ReplyTarget[] | undefined {
  const targets = (Array.isArray(value) ? value : [value]).map(parseReply).filter((target): target is ReplyTarget => !!target);
  return targets.length ? targets : undefined;
}

function parseReply(value: unknown): ReplyTarget | undefined {
  if (!isFields(value) || !isText(value.excerpt) || !value.excerpt) return undefined;
  return {
    excerpt: value.excerpt,
    ...(isText(value.entryId) ? { entryId: value.entryId } : {}),
    ...(value.cited === true ? { cited: true } : {}),
  };
}

function parseTarget(value: unknown): ChatDefaults["target"] {
  if (!isFields(value)) return undefined;
  if (value.kind === "direct" || value.kind === "orchestrator") return { kind: value.kind };
  if (value.kind === "agent" && isText(value.agentId)) return { kind: "agent", agentId: value.agentId };
  return undefined;
}

function parseOverrides(value: unknown): ChatDefaults | undefined {
  if (!isFields(value)) return undefined;
  const { access, activeTurnInput, createWorktree, effort, model } = value;
  const target = parseTarget(value.target);
  return {
    ...(access === "ask" || access === "full" ? { access } : {}),
    ...(activeTurnInput === "steer" || activeTurnInput === "queue" ? { activeTurnInput } : {}),
    ...(typeof createWorktree === "boolean" ? { createWorktree } : {}),
    ...(isFields(effort) && isTextOrNothing(effort.value) ? { effort: { value: effort.value ?? null } } : {}),
    ...(isFields(model) && isText(model.harness) && isTextOrNothing(model.model) && isTextOrNothing(model.account)
      ? { model: { harness: model.harness, model: model.model ?? null, account: model.account ?? null } }
      : {}),
    ...(target ? { target } : {}),
  };
}

function parseToolSelection(value: unknown): ChatToolSelection | undefined {
  if (!isFields(value) || !isText(value.harness) || !isTextOrNothing(value.account)) return undefined;
  const { harness, account, claudeSkills, codexAppsOff, codexSkillsOff, serversOff } = value;
  // A choice that reads only in part could turn back on a tool the person
  // turned off, so it is taken whole or not at all.
  if (claudeSkills !== undefined && claudeSkills !== null && !(isFields(claudeSkills) && isTextList(claudeSkills.only))) return undefined;
  if (!isFlagOrNothing(codexAppsOff)) return undefined;
  if (codexSkillsOff !== undefined && !isTextList(codexSkillsOff)) return undefined;
  if (serversOff !== undefined && !isTextList(serversOff)) return undefined;
  return {
    harness,
    ...(account !== undefined ? { account } : {}),
    ...(isFields(claudeSkills) ? { claudeSkills: { only: claudeSkills.only as string[] } } : {}),
    ...(typeof codexAppsOff === "boolean" ? { codexAppsOff } : {}),
    ...(codexSkillsOff ? { codexSkillsOff } : {}),
    ...(serversOff ? { serversOff } : {}),
  };
}

function parseNewChat(value: unknown): NewChatChoices | undefined {
  if (!isFields(value)) return undefined;
  const overrides = parseOverrides(value.overrides);
  const toolSelection = parseToolSelection(value.toolSelection);
  return {
    workspaceId: isText(value.workspaceId) ? value.workspaceId : null,
    ...(overrides ? { overrides } : {}),
    ...(isText(value.carryFromSessionId) ? { carryFromSessionId: value.carryFromSessionId } : {}),
    ...(toolSelection ? { toolSelection } : {}),
    ...(value.autoMode === true ? { autoMode: true } : {}),
    ...(value.cloud === true ? { cloud: true } : {}),
  };
}

function parseDraft(value: unknown): StoredDraft | undefined {
  if (!isFields(value) || !isText(value.text)) return undefined;
  const imageIds = Array.isArray(value.imageIds) ? [...new Set(value.imageIds.filter(isText))] : [];
  const replyTo = parseReplies(value.replyTo);
  if (!value.text.trim() && imageIds.length === 0 && !replyTo) return undefined;
  const newChat = parseNewChat(value.newChat);
  return { text: value.text, imageIds, ...(replyTo ? { replyTo } : {}), ...(newChat ? { newChat } : {}) };
}

/** Read saved drafts. An entry that does not parse is left out; the others stay. */
export function parseDraftFile(raw: string | null): Map<string, StoredDraft> {
  const drafts = new Map<string, StoredDraft>();
  let file: unknown;
  try {
    file = JSON.parse(raw ?? "null");
  } catch {
    return drafts;
  }
  if (!isFields(file) || file.version !== DRAFT_FILE_VERSION || !isFields(file.drafts)) return drafts;
  for (const [id, value] of Object.entries(file.drafts)) {
    const draft = parseDraft(value);
    if (id && draft) drafts.set(id, draft);
  }
  return drafts;
}

export function writeDraftFile(drafts: ReadonlyMap<string, StoredDraft>): string {
  return JSON.stringify({ version: DRAFT_FILE_VERSION, drafts: Object.fromEntries(drafts) });
}
