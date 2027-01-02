/**
 * Which transcript rows are calls to Bridge's own `html_render` tool, and the
 * page each one carried.
 *
 * Keyed on the canonical Bridge MCP identity (`bridgeTool.ts`), never on the
 * harness. Another server's `html_render` is just a tool call, and so is
 * `html_preview`: checking a page is tool work, not something to read.
 */

import { bridgeTool, bridgeToolArguments, bridgeToolData, bridgeToolFailed, bridgeToolSettled, bridgeToolTextOutputs } from "./bridgeTool";
import type { ConversationItem } from "./item";

const TOOLS = ["html_render"] as const;

/** Every refusal the server sends starts with this, on every harness. */
export const REFUSAL_PREFIX = "The page was not shown.";

type Data = Record<string, unknown>;

/** Whether a tool row's data names Bridge's `html_render` tool. */
export function isHtmlRenderData(data: Data): boolean {
  return bridgeToolData(data, TOOLS) !== undefined;
}

export function isHtmlRenderItem(item: ConversationItem): boolean {
  return bridgeTool(item, TOOLS) !== undefined;
}

export interface HtmlRenderInput {
  html: string;
  title: string;
  height: number | undefined;
}

/**
 * The page a call carried, or `undefined` while it is still being written
 * (a harness may stream the call's start before its arguments) or when the row
 * is not a render call at all.
 */
export function htmlRenderInput(item: ConversationItem): HtmlRenderInput | undefined {
  if (!isHtmlRenderItem(item)) return undefined;
  const input = bridgeToolArguments(item, "bridge");
  if (!input || typeof input.html !== "string" || input.html.trim() === "") return undefined;
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : "HTML page";
  return { html: input.html, title, height: typeof input.height === "number" ? input.height : undefined };
}

/** The title a call is writing, for its placeholder. */
export function htmlRenderTitle(item: ConversationItem): string | undefined {
  const input = bridgeToolArguments(item, "bridge");
  return typeof input?.title === "string" && input.title.trim() ? input.title.trim() : undefined;
}

/** The text the server returned, for a refused call. */
export function htmlRenderRefusal(item: ConversationItem): string | undefined {
  return bridgeToolTextOutputs(item, { includeErrors: true, includeItemText: true })[0];
}

export type HtmlRenderState = "writing" | "shown" | "refused";

/**
 * Where a render call is. A harness may report a refused call as completed
 * (the MCP result carries `isError`, not the item), so the refusal text the
 * server always sends is the signal of last resort.
 */
export function htmlRenderState(item: ConversationItem): HtmlRenderState {
  const flagged = bridgeToolFailed(item) || (htmlRenderRefusal(item)?.startsWith(REFUSAL_PREFIX) ?? false);
  if (flagged) return "refused";
  return bridgeToolSettled(item) ? "shown" : "writing";
}
