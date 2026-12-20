import type { ConversationItem } from "./item";

const TOOL = "html_render";
const CLAUDE_NAME = `mcp__bridge__${TOOL}`;
const OPENCODE_NAME = `bridge_${TOOL}`;

export const REFUSAL_PREFIX = "The page was not shown.";

type Data = Record<string, unknown>;

const objectValue = (value: unknown): Data | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Data) : undefined;

function parsedArguments(value: unknown): Data | undefined {
  if (typeof value === "string") {
    try {
      return objectValue(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return objectValue(value);
}

export function isHtmlRenderData(data: Data): boolean {
  if (data.name === CLAUDE_NAME) return true;
  if (data.type === "mcpToolCall") return data.server === "bridge" && data.tool === TOOL;
  return data.tool === OPENCODE_NAME;
}

export function isHtmlRenderItem(item: ConversationItem): boolean {
  return (item.type === "activity" || item.type === "artifact") && isHtmlRenderData(item.data);
}

export interface HtmlRenderInput {
  html: string;
  title: string;
  height: number | undefined;
}

export function htmlRenderInput(item: ConversationItem): HtmlRenderInput | undefined {
  if (!isHtmlRenderItem(item)) return undefined;
  const data = item.data;
  const input = parsedArguments(data.input)
    ?? parsedArguments(data.arguments)
    ?? parsedArguments(objectValue(data.state)?.input);
  if (!input || typeof input.html !== "string" || input.html.trim() === "") return undefined;
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : "HTML page";
  return { html: input.html, title, height: typeof input.height === "number" ? input.height : undefined };
}

export function htmlRenderTitle(item: ConversationItem): string | undefined {
  const data = item.data;
  const input = parsedArguments(data.input) ?? parsedArguments(data.arguments) ?? parsedArguments(objectValue(data.state)?.input);
  return typeof input?.title === "string" && input.title.trim() ? input.title.trim() : undefined;
}

export function htmlRenderRefusal(item: ConversationItem): string | undefined {
  const data = item.data;
  const state = objectValue(data.state);
  const result = objectValue(data.result);
  const fromContent = (content: unknown) => Array.isArray(content)
    ? content.map(part => objectValue(part)?.text).filter((text): text is string => typeof text === "string").join("\n")
    : typeof content === "string" ? content : undefined;
  const candidates = [
    typeof data.aggregatedOutput === "string" ? data.aggregatedOutput : undefined,
    fromContent(data.content),
    fromContent(result?.content),
    typeof state?.output === "string" ? state.output : undefined,
    typeof state?.error === "string" ? state.error : undefined,
    typeof objectValue(data.error)?.message === "string" ? (objectValue(data.error)!.message as string) : undefined,
    item.text || undefined,
  ];
  return candidates.find(text => text && text.trim().length > 0)?.trim();
}

export type HtmlRenderState = "writing" | "shown" | "refused";

export function htmlRenderState(item: ConversationItem): HtmlRenderState {
  const data = item.data;
  const state = objectValue(data.state);
  const result = objectValue(data.result);
  const flagged = item.status === "failed"
    || data.is_error === true
    || result?.isError === true
    || state?.status === "error"
    || objectValue(data.error) !== undefined
    || (htmlRenderRefusal(item)?.startsWith(REFUSAL_PREFIX) ?? false);
  if (flagged) return "refused";
  const settled = item.status === "completed" || state?.status === "completed";
  return settled ? "shown" : "writing";
}
