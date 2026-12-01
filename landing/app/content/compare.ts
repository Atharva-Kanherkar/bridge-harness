/*
 * The comparison page's facts. Kept as data so a row can be corrected in one place when a
 * competitor ships something new.
 *
 * Rules for this file, which the tests enforce:
 * - Every row carries one cell per product, in `products` order.
 * - Only claim what Bridge ships today. A feature on the roadmap does not go in a table.
 * - Competitor cells describe what that product publishes. Never guess. A cell about another
 *   product stays only when that product's own site, documentation or public repository says
 *   it; otherwise the cell reads "Not verified". An absence ("Not offered") is never claimed,
 *   because a product page cannot prove one.
 * - `comparedOn` moves only when every cell about another product was re-read that month.
 */

export const comparedOn = "December 2026";

export const products = [
  { id: "bridge", name: "Bridge", note: "This is us" },
  { id: "conductor", name: "Conductor", note: "conductor.build" },
  { id: "orca", name: "Orca", note: "orca.dev" },
  // Superset renamed itself Paradev; superset.sh redirects to paradev.com.
  { id: "paradev", name: "Paradev", note: "paradev.com, was Superset" },
  { id: "t3", name: "T3 Code", note: "t3.codes" },
] as const;

export type CompareRow = { label: string; hint?: string; cells: string[] };
export type CompareTable = { id: string; title: string; text: string; rows: CompareRow[] };

const unverified = "Not verified";

/**
 * A cell that states an absence, so the table can dim it. "Not verified" is not one: it says we
 * could not confirm the cell, which is not the same as the product lacking the feature.
 */
export function readsAsAbsence(value: string) {
  return /^(No|Not offered|Not published|Not applicable|Closed source|Limits apply)$/.test(value);
}

export const licenseTable: CompareTable = {
  id: "open-source",
  title: "Open source, checked line by line",
  text: "Free to run is not the same as free to own. These are the licenses and the price gates.",
  rows: [
    {
      label: "License",
      hint: "The terms you actually get.",
      cells: ["MIT", "Proprietary", "MIT", "MIT", "MIT"],
    },
    {
      label: "Read the source",
      hint: "Every line of the app, not a plugin API.",
      cells: ["Yes", unverified, "Yes", "Yes", "Yes"],
    },
    {
      label: "Fork it and ship your own build",
      cells: ["Yes", "Terms bar derivative works", "Yes", "Yes", "Yes, under your own branding"],
    },
    {
      label: "Price for local parallel agents",
      cells: ["Free", "Free", "Free", "Free", "Free"],
    },
    {
      label: "Features locked behind a paid plan",
      hint: "Published plans, not our estimate.",
      cells: [
        "None",
        "Pro adds cloud workspaces and the API",
        "Free and open source, per its site",
        "Pro, 20 USD per seat",
        "More than 3 T3 Connect machines needs a paid T3 Chat account",
      ],
    },
    {
      label: "Your code and credentials leave the machine",
      cells: [
        "Only to your model provider; sign-in sync is opt in",
        "Cloud workspaces store chats on its servers",
        "Phone pairing prefers Orca Relay, which needs sign-in",
        "Remote access on Pro, cloud workspaces on Team",
        "Opt in through T3 Connect",
      ],
    },
  ],
};

export const controlTable: CompareTable = {
  id: "supervision",
  title: "Supervision, built into the runtime",
  text: "Every product here runs agents in parallel. These rows are the controls Bridge enforces around them; a cell that says Not verified is one we could not confirm from that product's own pages.",
  rows: [
    {
      label: "Policy engine on every gate",
      hint: "Write scope, worktree isolation, concurrency, delegation depth, retries, per-turn budgets.",
      cells: ["Yes", unverified, unverified, unverified, "Managed policy caps permission modes and providers"],
    },
    {
      label: "Agents delegate to worker agents",
      hint: "An orchestrator hands a typed objective to a worker, inside a scope you approved.",
      cells: [
        "Yes",
        "An API creates workspaces and sends prompts, in beta",
        "Orchestration with coordinator and workers, experimental",
        "Agents orchestrate others through its CLI and MCP server",
        "The delegate_task tool",
      ],
    },
    {
      label: "A different model family can be required to verify the work",
      hint: "When a check asks for it, the completion gate rejects a pass from the model family that wrote the code.",
      cells: ["Yes", unverified, unverified, unverified, unverified],
    },
    {
      label: "Approvals rendered as app UI",
      hint: "Risky commands, out-of-scope writes, and delegation pause for one click.",
      cells: ["Yes", "Tool approval, an enterprise setting", "Pre-fills each CLI's permission-bypass flag", unverified, "Permission modes per thread"],
    },
    {
      label: "Routing can never widen a permission",
      hint: "Model choice ranks what policy already allows. It cannot grant anything.",
      cells: ["By design", unverified, unverified, unverified, "A delegated subagent never exceeds its parent's permission mode"],
    },
  ],
};

export const workTable: CompareTable = {
  id: "your-work",
  title: "Your history, your spend, your models",
  text: "What happens after the agent stops typing. This is where a terminal wrapper runs out.",
  rows: [
    {
      label: "Append-only local history you can rewind and fork",
      hint: "Immutable entries in SQLite on your disk, survivable across restarts.",
      cells: [
        "Yes",
        "Local files in its Application Support folder",
        "Reads the transcripts your agent CLIs leave on disk",
        unverified,
        unverified,
      ],
    },
    {
      label: "Switch model or provider inside one conversation",
      hint: "The provider session restarts. Your thread stays.",
      cells: ["Yes", "One model per chat", unverified, unverified, "Yes, mid-thread"],
    },
    {
      label: "Cost, rate limits, and context pressure per provider",
      hint: "Cost per harness and per model, plus what the cache saved you.",
      cells: ["Built in", unverified, "Usage and rate limits in the status bar", unverified, "A Usage view with tokens, cost and subscription quotas"],
    },
    {
      label: "Memory that carries across agents and repositories",
      hint: "Preferences and project decisions recalled into any session.",
      cells: ["Built in", unverified, "Follows each agent's own memory files", unverified, unverified],
    },
    {
      label: "Lend an agent a logged-in browser tab",
      hint: "You approve one tab. No password, cookie, or profile is ever copied.",
      cells: ["Yes", unverified, unverified, unverified, "Agents drive its preview browser; signed-in cookies can be imported"],
    },
    {
      label: "Typed protocol with generated schemas",
      hint: "JSON-RPC over a local socket, so CI and scripts drive the same runtime the app does.",
      cells: ["Yes, free", "API on Pro, in beta", "A CLI for the running app", "CLI, SDK and MCP server", "A CLI and an MCP server"],
    },
  ],
};

export const parityTable: CompareTable = {
  id: "table-stakes",
  title: "Table stakes, all matched",
  text: "The things every serious tool in this category does. Bridge does them too.",
  rows: [
    { label: "Run several coding agents at once", cells: ["Yes", "Yes", "Yes", "Yes", "Yes"] },
    {
      label: "An isolated Git worktree and branch per task",
      cells: ["Yes", "Yes", "Yes", "Yes", "Yes, per thread, optional"],
    },
    { label: "Uses the subscriptions you already pay for", cells: ["Yes", "Yes", "Yes", "Yes", "Yes"] },
    { label: "Review the diff before anything lands", cells: ["Yes", "Yes", "Yes", "Yes", "Yes"] },
    { label: "Built-in terminals for the CLIs themselves", cells: ["Yes", "Yes", "Yes", "Yes", "Yes"] },
  ],
};

export const tables = [licenseTable, controlTable, workTable, parityTable];

export const edges = [
  {
    title: "MIT, all the way down",
    body: "The whole app is MIT licensed. No source-available asterisk, no clause about what you may build with it, no seat that unlocks the real product.",
  },
  {
    title: "Rules, not vibes",
    body: "Scope, isolation, concurrency, depth, retries, and budgets are enforced by one policy engine. Nothing in the app can widen a permission it did not grant.",
  },
  {
    title: "Nobody marks their own homework",
    body: "A completion gate can demand that a different model family verifies the change. Evidence from the harness that wrote the code is rejected.",
  },
  {
    title: "One thread, every model",
    body: "Change model or provider in the middle of a conversation. The provider process restarts underneath. Your history and context stay put.",
  },
  {
    title: "History you own",
    body: "Every message, plan, tool call, and approval lands in an append-only local store. Rewind to any point, fork it, and try a second approach.",
  },
  {
    title: "Spend visible before the wall",
    body: "Cost per harness and per model, rate-limit status, and context pressure sit in the app. You switch or wrap up before quality drops.",
  },
];

export const scope = "Bridge is a native desktop app for macOS. Everything runs on your machine.";
