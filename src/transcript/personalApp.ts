import { bridgeTool, bridgeToolAnswers, isContentHash } from "./bridgeTool";
import type { ConversationItem } from "./item";

export type PersonalAppTool = "draft" | "open";
export type PersonalAppReference =
  | { kind: "draft"; draftId: string; contentHash: string }
  | { kind: "open"; openId: string; contentHash: string };

/** Which personal-app tool this call is. */
export function personalAppTool(item: ConversationItem): PersonalAppTool | undefined {
  const tool = bridgeTool(item, ["apps_draft", "apps_open"]);
  return tool && (tool === "apps_draft" ? "draft" : "open");
}

export function isPersonalAppItem(item: ConversationItem): boolean {
  return personalAppTool(item) !== undefined;
}

/** Read only the answer's identity. Streamed HTML and input never get rendered. */
export function personalAppReference(item: ConversationItem): PersonalAppReference | undefined {
  const tool = personalAppTool(item);
  if (!tool) return undefined;
  for (const { contentHash, draftId, openId } of bridgeToolAnswers(item)) {
    if (!isContentHash(contentHash)) continue;
    if (tool === "draft" && typeof draftId === "string" && draftId.length <= 100) return { kind: "draft", draftId, contentHash };
    if (tool === "open" && typeof openId === "string" && openId.length <= 100) return { kind: "open", openId, contentHash };
  }
  return undefined;
}
