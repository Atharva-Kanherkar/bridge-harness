import { useMemo } from "react";
import { mergeConversationProjections, reduceConversation, toolCallDisplay, type ConversationItem, type ToolCallDisplay } from "./conversation";
import { projectSessionConversationCached } from "./transcript/projectionCache";
import type { AgentEvent, SessionEntry } from "./types";

export type ChatFileChange = "A" | "M";

type Op = "add" | "update" | "delete";

export function chatChangedFiles(
  items: Iterable<ConversationItem>,
  roots: readonly (string | null | undefined)[],
): Map<string, ChatFileChange> {
  const bases = normalizedRoots(roots);
  const changes = new Map<string, ChatFileChange>();
  for (const item of items) {
    if (item.type !== "activity" && item.type !== "diff") continue;
    const tool = toolCallDisplay(item);
    if (tool.verb !== "edit" || tool.status === "failed" || tool.preparing) continue;
    for (const touch of touchedFiles(item, tool)) {
      const path = workspaceRelative(touch.path, bases);
      if (!path) continue;
      if (touch.op === "delete") { changes.delete(path); continue; }
      if (!changes.has(path)) changes.set(path, touch.op === "add" ? "A" : "M");
    }
  }
  return changes;
}

const NO_CHANGES: ReadonlyMap<string, ChatFileChange> = new Map();

export function useChatChangedFiles({ enabled, sessionId, entries, activeLeafId, events, roots }: {
  enabled: boolean;
  sessionId: string | undefined;
  entries: SessionEntry[] | undefined;
  activeLeafId: string | null | undefined;
  events: readonly AgentEvent[];
  roots: readonly (string | null | undefined)[];
}): ReadonlyMap<string, ChatFileChange> {
  const rootKey = roots.filter(Boolean).join("\0");
  return useMemo(() => {
    if (!enabled || !sessionId) return NO_CHANGES;
    const durable = entries?.length ? projectSessionConversationCached(entries, activeLeafId ?? null) : [];
    const live = reduceConversation(events.filter(event => event.sessionId === sessionId));
    return chatChangedFiles(mergeConversationProjections(durable, live), rootKey ? rootKey.split("\0") : []);
  }, [enabled, sessionId, entries, activeLeafId, events, rootKey]);
}

interface Touch {
  path: string;
  op: Op;
}

function touchedFiles(item: ConversationItem, tool: ToolCallDisplay): Touch[] {
  const data = item.data;
  if (Array.isArray(data.changes) && data.changes.length) {
    return data.changes.flatMap(change => {
      const record = change && typeof change === "object" ? change as Record<string, unknown> : {};
      const path = typeof record.path === "string" ? record.path : undefined;
      return path ? [{ path, op: changeOp(record.kind) ?? "update" }] : [];
    });
  }
  const op = toolOp(item, tool);
  if (Array.isArray(data.paths) && data.paths.length) {
    return data.paths.filter((path): path is string => typeof path === "string" && !!path.trim()).map(path => ({ path, op }));
  }
  return tool.path ? [{ path: tool.path, op }] : [];
}

function changeOp(kind: unknown): Op | undefined {
  const value = typeof kind === "string" ? kind : kind && typeof kind === "object" ? (kind as Record<string, unknown>).type : undefined;
  if (value === "add" || value === "create") return "add";
  if (value === "delete" || value === "remove") return "delete";
  if (value === "update" || value === "modify") return "update";
  return undefined;
}

function toolOp(item: ConversationItem, tool: ToolCallDisplay): Op {
  if (item.data.kind === "delete") return "delete";
  if (tool.glyph === "file-plus") return /\bhas been (?:updated|overwritten)\b/i.test(tool.output ?? "") ? "update" : "add";
  if (tool.patch && /^(?:--- \/dev\/null|new file mode)/m.test(tool.patch)) return "add";
  return "update";
}

function normalizedRoots(roots: readonly (string | null | undefined)[]): string[] {
  return roots
    .filter((root): root is string => !!root && root.startsWith("/"))
    .map(root => root.replace(/\/+$/, ""))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
}

function workspaceRelative(path: string, roots: readonly string[]): string | undefined {
  const trimmed = path.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("/")) return trimmed.replace(/^(?:\.\/)+/, "") || undefined;
  for (const root of roots) {
    if (trimmed.startsWith(`${root}/`)) return trimmed.slice(root.length + 1) || undefined;
  }
  return undefined;
}
