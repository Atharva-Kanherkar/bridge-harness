/**
 * Which transcript rows are Bridge's own `bridge-org` write tools that left
 * an organization change waiting for the person, and the id of that change.
 *
 * Keyed on the server and tool, never on the harness: Claude names the tool
 * `mcp__bridge-org__policy_change`, Codex sends an `mcpToolCall` with
 * `server: "bridge-org"`, OpenCode names it `bridge-org_policy_change`, and
 * ACP agents (Cursor, Grok, Gemini) title it `bridge-org: policy_change`.
 * Only Bridge's tool answer is read: text the model wrote, tool input, or
 * another server's tool of the same name never makes a card.
 */

import type { ConversationItem } from "./item";
import { answers, parsed } from "./agentArtifactChange";

const SERVER = "bridge-org";
export const ORG_WRITE_TOOLS = new Set(["policy_change", "team_create", "team_member_add", "member_invite", "budget_create", "decision_approve"]);
const APPROVAL_ID = /^ochg_[0-9a-f]{32}$/;
const ACP_TITLE = /^\s*(?:mcp__)?bridge-org(?:\s*[:/.]\s*|_{1,2})([a-z_]+)\s*$/;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function toolOf(item: ConversationItem): string | undefined {
  const data = item.data;
  if (typeof data.name === "string" && data.name.startsWith(`mcp__${SERVER}__`)) return data.name.slice(`mcp__${SERVER}__`.length);
  if (data.type === "mcpToolCall") return data.server === SERVER && typeof data.tool === "string" ? data.tool : undefined;
  if (typeof data.tool === "string" && data.tool.startsWith(`${SERVER}_`)) return data.tool.slice(`${SERVER}_`.length);
  const acp = typeof item.title === "string" && object(data.update) !== undefined ? ACP_TITLE.exec(item.title) : null;
  return acp ? acp[1] : undefined;
}

/** Whether a tool row is one of Bridge's `bridge-org` write tools. */
export function isOrgChangeItem(item: ConversationItem): boolean {
  if (item.type !== "activity" && item.type !== "artifact") return false;
  const tool = toolOf(item);
  return tool !== undefined && ORG_WRITE_TOOLS.has(tool);
}

/** The id of the organization change a call left for the person, once the call has answered with one. */
export function orgChangeApprovalId(item: ConversationItem): string | undefined {
  if (!isOrgChangeItem(item)) return undefined;
  if (item.status === "failed" || item.data.is_error === true) return undefined;
  const result = object(item.data.result);
  const state = object(item.data.state);
  const start = object(item.data.update);
  const acpFrame = object(start?.update) ?? start;
  if (
    result?.isError === true
    || state?.status === "error"
    || object(item.data.rawOutput)?.isError === true
    || object(acpFrame?.rawOutput)?.isError === true
  ) return undefined;
  const texts = (value: unknown) => typeof value === "string" ? [value] : Array.isArray(value) ? value.map(part => object(part)?.text) : [];
  const acpNested = (value: unknown) => Array.isArray(value) ? value.map(part => object(object(part)?.content)?.text) : [];
  const fromAcp = (frame: Record<string, unknown> | undefined) => frame ? [
    frame.rawOutput, object(frame.rawOutput)?.structuredContent, ...texts(object(frame.rawOutput)?.content), ...acpNested(frame.content),
  ] : [];
  const candidates = [...answers(item), ...fromAcp(item.data), ...fromAcp(acpFrame)];
  for (const candidate of candidates) {
    const answer = parsed(candidate);
    if (answer?.status === "needs_approval" && typeof answer.approvalId === "string" && APPROVAL_ID.test(answer.approvalId)) {
      return answer.approvalId;
    }
  }
  return undefined;
}
