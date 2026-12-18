import type { Session } from "../types";

const NAMES = [
  "Alder", "Aspen", "Birch", "Bramble", "Cedar", "Clover", "Cobalt", "Coral",
  "Cypress", "Dune", "Ember", "Fennel", "Fern", "Finch", "Flint", "Garnet",
  "Hazel", "Heron", "Indigo", "Iris", "Jasper", "Juniper", "Kestrel", "Lark",
  "Linden", "Maple", "Marlin", "Moss", "Nova", "Oak", "Onyx", "Orchid",
  "Pebble", "Pike", "Quartz", "Quill", "Rain", "Reed", "Rowan", "Sage",
  "Slate", "Sorrel", "Sparrow", "Tamarind", "Teal", "Thistle", "Wren", "Yarrow",
];

export function agentName(sessionId: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < sessionId.length; index += 1) {
    hash ^= sessionId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return NAMES[(hash >>> 0) % NAMES.length];
}

export function agentRole(label: string): string {
  return label.split(" · ")[0]?.trim() || label;
}

export function agentTopic(session: Pick<Session, "title" | "label">): string | undefined {
  const title = session.title?.trim();
  return title && title !== session.label ? title : undefined;
}
