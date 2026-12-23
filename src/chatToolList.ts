// How the tools menu of a chat arranges its items: tabs, groups, short names and search.
import type { ChatToolItem } from "./types";

export const TOOL_SECTIONS = [
  { title: "Connectors", kinds: ["server", "apps", "app"] },
  { title: "Skills", kinds: ["skill", "allSkills"] },
  { title: "Plugins", kinds: ["plugin"] },
] as const satisfies readonly { title: string; kinds: readonly ChatToolItem["kind"][] }[];

export type ToolTab = (typeof TOOL_SECTIONS)[number]["title"] | "Off";

/** A list longer than this gets the search field and the tabs. */
export const LONG_LIST = 10;

/** The name of an item under its group heading, without the source that the heading already says. */
export function shortLabel(item: Pick<ChatToolItem, "label" | "group">): string {
  const prefix = [`plugin:${item.group}:`, `${item.group}:`, `${item.group} `].find(candidate => item.label.startsWith(candidate));
  return (prefix && item.label.slice(prefix.length).trim()) || item.label;
}

/** Whether each word of the query is in the name, the id or the group of an item. */
export function matchesTool(item: ChatToolItem, query: string): boolean {
  const text = `${item.label} ${item.id} ${item.group}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every(word => text.includes(word));
}

/** The groups in the order the host lists them, those with no switch last, each sorted by the name on screen. */
export function groupTools(items: ChatToolItem[]): [string, ChatToolItem[]][] {
  const groups = new Map<string, ChatToolItem[]>();
  for (const item of items) {
    const group = groups.get(item.group);
    if (group) group.push(item);
    else groups.set(item.group, [item]);
  }
  const locked = (entries: ChatToolItem[]) => Number(entries.every(entry => entry.state === "fixed"));
  return [...groups].sort(([, a], [, b]) => locked(a) - locked(b)).map(([group, entries]) => [
    group,
    entries.sort((a, b) => shortLabel(a).localeCompare(shortLabel(b), undefined, { sensitivity: "base", numeric: true })),
  ]);
}

const FOLDED = 6;

/** The first items of a long group. A fold that hides only one or two items is not worth its button. */
export function foldedTools(entries: ChatToolItem[]): ChatToolItem[] {
  return entries.length > FOLDED + 2 ? entries.slice(0, FOLDED) : entries;
}

/** The tabs that have items, with their counts. */
export function toolTabs(items: ChatToolItem[]): { tab: ToolTab; count: number }[] {
  const tabs: { tab: ToolTab; count: number }[] = TOOL_SECTIONS.map(section => ({ tab: section.title, count: sectionItems(items, section).length }));
  tabs.push({ tab: "Off", count: items.filter(item => item.state === "off").length });
  return tabs.filter(entry => entry.count > 0);
}

export function sectionItems(items: ChatToolItem[], section: (typeof TOOL_SECTIONS)[number]): ChatToolItem[] {
  return items.filter(item => (section.kinds as readonly string[]).includes(item.kind));
}
