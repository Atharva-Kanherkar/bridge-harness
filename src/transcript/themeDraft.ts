import { bridgeTool, bridgeToolAnswers, isContentHash } from "./bridgeTool";
import type { ConversationItem } from "./item";

/** A call of `themes_draft`: a color theme the agent proposes, shown as a card. */
export const isThemeDraftItem = (item: ConversationItem): boolean => bridgeTool(item, ["themes_draft"]) !== undefined;

/** The draft the call answered with. What the agent sent is never read: the core has what it accepted. */
export function themeDraftReference(item: ConversationItem): { draftId: string; contentHash: string } | undefined {
  if (!isThemeDraftItem(item)) return undefined;
  for (const { contentHash, draftId } of bridgeToolAnswers(item)) {
    if (isContentHash(contentHash) && typeof draftId === "string" && draftId.length <= 100) return { draftId, contentHash };
  }
  return undefined;
}
