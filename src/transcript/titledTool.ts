/**
 * Tools an ACP agent names only in a call's title.
 *
 * ACP carries a category, not a tool name, so some agents title a call after
 * the tool: `Running view_file`, `Run edit_file?`, `MCP Tool notes_search`.
 * Shown as they come, those read like shell commands.
 */

import type { ToolGlyph, ToolVerb } from "./toolCall";

export interface TitledAction {
  verb: ToolVerb;
  glyph: ToolGlyph;
  doing: string;
  done: string;
  /** What the row names after the verb. */
  on: "file" | "query" | "url" | "nothing";
}

export interface TitledTool {
  name: string;
  /** The MCP server behind the tool. */
  server?: string;
  action?: TitledAction;
}

const READ: TitledAction = { verb: "read", glyph: "file", doing: "Reading", done: "Read", on: "file" };
const EDIT: TitledAction = { verb: "edit", glyph: "pencil", doing: "Editing", done: "Edited", on: "file" };
const CREATE: TitledAction = { verb: "edit", glyph: "file-plus", doing: "Creating", done: "Created", on: "file" };
const LIST: TitledAction = { verb: "read", glyph: "folder", doing: "Listing", done: "Listed", on: "file" };
const SEARCH: TitledAction = { verb: "search", glyph: "search", doing: "Searching", done: "Searched", on: "query" };
const WEB: TitledAction = { verb: "search", glyph: "globe", doing: "Searching the web", done: "Searched the web", on: "query" };
const FETCH: TitledAction = { verb: "search", glyph: "globe", doing: "Fetching", done: "Fetched", on: "url" };

const ACTIONS = new Map<string, TitledAction>([
  ["view_file", READ], ["read_file", READ], ["view_file_outline", READ], ["view_code_item", READ],
  ["edit_file", EDIT], ["replace_file_content", EDIT], ["multi_replace_file_content", EDIT],
  ["create_file", CREATE], ["write_file", CREATE], ["write_to_file", CREATE],
  ["list_dir", LIST], ["list_directory", LIST],
  ["grep_search", SEARCH], ["find_by_name", SEARCH], ["search_files", SEARCH],
  ["search_web", WEB], ["read_url_content", FETCH],
  ["update_steps", { verb: "tool", glyph: "list", doing: "Updating steps", done: "Updated steps", on: "nothing" }],
  ["manage_task", { verb: "tool", glyph: "list", doing: "Managing a background task", done: "Managed a background task", on: "nothing" }],
  ["schedule", { verb: "tool", glyph: "list", doing: "Setting a timer", done: "Set a timer", on: "nothing" }],
]);

/** Families of tools only Bridge's own server has. */
const BRIDGE_TOOL = /^(?:notes|artifacts|apps|themes|html|memory|settings|chats|outgoing|device|notify|playbook)_/;

/** The tool a title names, or undefined for a title that is prose or a command. */
export function titledTool(title: string): TitledTool | undefined {
  const mcp = /^MCP Tool:? ([\w-]+)\??$/i.exec(title)?.[1] ?? /^bridge_[a-z_]+$/.exec(title)?.[0];
  if (mcp) {
    const name = mcp.replace(/^bridge_/, "");
    return { name, server: name !== mcp || BRIDGE_TOOL.test(name) ? "bridge" : undefined };
  }
  const name = /^Run(?:ning)? ([a-z][a-z0-9]*(?:_[a-z0-9]+)+|schedule)\??$/.exec(title)?.[1];
  return name ? { name, action: ACTIONS.get(name) } : undefined;
}
