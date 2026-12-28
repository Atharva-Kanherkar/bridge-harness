// What the tools control shows of a chat's tools: the rows with the choice on
// them, how many are off, and whether the choice applies. Shared with the
// phone through phoneShared.ts.

import { baseChoice, fits, overlay, type Choice } from "./chatToolChoice";
import { formatTokens } from "./contextReading";
import { normalizeAccount } from "./providerAccounts";
import type { ChatToolItem, ChatTools, ChatToolSelection, ChatToolsDraft } from "./types";

const HARNESS_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

export const describeToolTarget = (harness: string, account: string | null) =>
  `${HARNESS_LABEL[harness] ?? harness} (${account ? `account ${account}` : "own login"})`;

export type ChatToolsView = {
  items: ChatToolItem[];
  base: Choice | null;
  offCount: number;
  /** A draft's choice made for another harness or account. */
  draftTarget: string | null;
  notApplied: string | null;
  choiceNotApplied: boolean;
  /** The harness lists no tools and reads no source. */
  unitless: boolean;
  /** Nothing to show, and no choice of another target to clear. */
  hidden: boolean;
  loading: boolean;
  chipLabel: string;
  /** Short words for a choice that differs from all on; null at all on. */
  change: string | null;
  /** The Options row's own words. */
  status: string;
};

/** A chat's tools as the control draws them. A draft passes its own choice. */
export function chatToolsView(data: ChatTools | undefined, loadError: string | undefined, draft?: { target: ChatToolsDraft; choice: ChatToolSelection | null }): ChatToolsView {
  const saved = draft ? draft.choice : data?.choice ?? null;
  const draftAccount = draft ? normalizeAccount(draft.target.harness, draft.target.account ?? null) : null;
  const draftTarget = draft && saved && !fits(saved, draft.target.harness, draftAccount)
    ? `Chosen for ${describeToolTarget(saved.harness, normalizeAccount(saved.harness, saved.account))}, not applied`
    : null;
  const unitless = !!data && data.items.length === 0 && data.sources.length === 0;
  const account = data ? normalizeAccount(data.harness, data.account) : null;
  const own = !!data && fits(saved, data.harness, account);
  const base = data ? baseChoice(saved, data.harness, account) : null;
  // The Mac reads a draft without its choice, and a choice of another account
  // is ignored at the next launch, so the local choice sets the states.
  const local = !!draft || (!!saved && !own);
  const items = !data || !base ? [] : local ? overlay(data.items.filter(entry => entry.seen), base) : data.items;
  const offCount = items.filter(item => item.state === "off").length;
  const notApplied = draftTarget ?? (data && !data.selection.applies ? data.selection.notAppliedReason ?? "Not applied" : null);
  const choiceNotApplied = !!notApplied && !!saved;
  const loading = !data && !loadError;
  return {
    items,
    base,
    offCount,
    draftTarget,
    notApplied,
    choiceNotApplied,
    unitless,
    hidden: unitless && !draftTarget,
    loading,
    chipLabel: loading ? "Tools: loading" : choiceNotApplied ? "Tools: not applied" : offCount ? `Tools: ${offCount} left out` : "Tools: all on",
    change: loading ? null : choiceNotApplied ? "Tools not applied" : offCount ? `${offCount} ${offCount === 1 ? "tool" : "tools"} off` : null,
    status: loading ? "Loading" : choiceNotApplied ? "Not applied" : offCount ? `${offCount} off` : loadError ? "Couldn't load" : "All on",
  };
}

export function toolFigureText(item: ChatToolItem): string | null {
  return item.tokens ? `${formatTokens(item.tokens.value)} tokens · ${item.tokens.source}` : null;
}

export const TOOLS_TEXT = {
  title: "Tools of this chat",
  draftHint: "Turn off what this chat does not need.",
  chatHint: "Turn off what this chat does not need, from its next turn.",
  saved: "Saved. The change applies at the next turn.",
  refused: "The tool choice wasn't saved.",
  saveFailed: "Couldn't save the tool choice.",
  loadFailed: "Couldn't load this chat's tools.",
  nothing: "Nothing to list yet.",
  turnAllOn: "Turn all on",
  clearChoice: "Clear this choice",
  search: "Search tools",
  readFrom: "Read from",
  notListed: "Saved, not listed now",
} as const;
