/**
 * Pure helpers for the Factory Run Cockpit: which column a task sits in, how
 * close a run is to each budget, and how spend reads.
 */

import type {
  FactoryBudgetScope,
  FactoryRunStage,
  FactoryScopeSpend,
  FactoryTask,
  FactoryTaskState,
  FactoryWorkStage,
  RunCockpitResult,
} from "./protocol/generated/protocol";

/** The run's stages, in order, as the stage strip shows them. */
export const RUN_STAGES: { stage: FactoryRunStage; label: string }[] = [
  { stage: "shaping", label: "Shaping" },
  { stage: "prototyping", label: "Prototyping" },
  { stage: "blueprint", label: "Blueprint" },
  { stage: "build", label: "Build" },
  { stage: "verify", label: "Verify" },
  { stage: "integrate", label: "Integrate" },
  { stage: "done", label: "Done" },
];

export const TASK_STATE_LABEL: Record<FactoryTaskState, string> = {
  pending: "Waiting",
  ready: "Ready",
  running: "Building",
  verifying: "Verifying",
  prOpen: "Pull request open",
  merged: "Merged",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const WORK_STAGE_LABEL: Record<FactoryWorkStage, string> = {
  shaping: "Shaping",
  blueprint: "Blueprint",
  securityReview: "Security review",
  architectureReview: "Architecture review",
  build: "Build",
  lintFix: "Lint fix",
  rebaseConflict: "Rebase conflict",
  verify: "Verify",
};

export const SCOPE_LABEL: Record<FactoryBudgetScope, string> = {
  run: "Run",
  initiative: "Initiative",
  team: "Team",
  org: "Organization",
  project: "Project",
};

export type CockpitColumn = {
  /** `lane-1`, or `review`, `queued`, `finished`. */
  id: string;
  label: string;
  tasks: FactoryTask[];
};

const FINISHED: FactoryTaskState[] = ["merged", "failed", "cancelled"];
const QUEUED: FactoryTaskState[] = ["pending", "ready"];

/**
 * One column per lane up to the run's cap (empty lanes included, so the
 * cap reads at a glance), then open pull requests, the queue and what
 * finished. Each keeps Blueprint order.
 */
export function cockpitColumns(cockpit: RunCockpitResult): CockpitColumn[] {
  const byId = new Map(cockpit.tasks.map(task => [task.id, task]));
  const held = new Map(cockpit.lanes.held.map(lane => [lane.laneId, lane.taskId]));
  const laneIds = new Set<string>(cockpit.lanes.held.map(lane => lane.laneId));
  for (let n = 1; n <= cockpit.lanes.cap; n += 1) laneIds.add(`lane-${n}`);
  const laneNumber = (id: string) => Number(id.replace(/^lane-/, "")) || 0;
  const lanes = [...laneIds].sort((a, b) => laneNumber(a) - laneNumber(b)).map(id => {
    const task = byId.get(held.get(id) ?? "");
    return { id, label: `Lane ${laneNumber(id)}`, tasks: task ? [task] : [] };
  });
  const inLane = new Set(cockpit.lanes.held.map(lane => lane.taskId));
  const rest = cockpit.tasks.filter(task => !inLane.has(task.id));
  return [
    ...lanes,
    { id: "review", label: "Pull requests", tasks: rest.filter(task => task.state === "prOpen") },
    // A building task without a lane only shows up mid-update: it waits.
    { id: "queued", label: "Queued", tasks: rest.filter(task => QUEUED.includes(task.state) || task.state === "running" || task.state === "verifying") },
    { id: "finished", label: "Finished", tasks: rest.filter(task => FINISHED.includes(task.state)) },
  ];
}

export type SpendLevel = "normal" | "warning" | "exhausted";

/** Warning from 80% of a limit, exhausted at it: the gate refuses there. */
export function spendLevel(fraction: number): SpendLevel {
  if (fraction >= 1) return "exhausted";
  if (fraction >= 0.8) return "warning";
  return "normal";
}

export type SpendDimension = "usd" | "tokens" | "runtime";

export type SpendMeter = {
  dimension: SpendDimension;
  label: string;
  /** The scope whose limit is closest. */
  scope: FactoryBudgetScope;
  monthly: boolean;
  /** Spent over limit, not clamped. */
  fraction: number;
  level: SpendLevel;
  spent: string;
  limit: string;
};

const MICROUSD_PER_CENT = 10_000;

/** `$12.34`, rounded up to the cent like the gate's own display. */
export function formatUsd(microusd: number): string {
  const cents = Math.ceil(microusd / MICROUSD_PER_CENT);
  return `$${(cents / 100).toFixed(2)}`;
}

/** `950`, `12.3k`, `4.1M`. */
export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return `${trim(tokens / 1_000)}k`;
  return `${trim(tokens / 1_000_000)}M`;
}

/** `45s`, `12m`, `2h 5m`. */
export function formatRuntime(ms: number): string {
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)}h ${rest}m` : `${Math.floor(minutes / 60)}h`;
}

function trim(value: number): string {
  return value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
}

type Reading = { spent: number; limit: number; spentText: string; limitText: string };

function reading(budget: FactoryScopeSpend, dimension: SpendDimension): Reading | undefined {
  if (dimension === "usd" && budget.limitUsdCents != null) {
    return { spent: budget.spentMicrousd, limit: budget.limitUsdCents * MICROUSD_PER_CENT, spentText: formatUsd(budget.spentMicrousd), limitText: formatUsd(budget.limitUsdCents * MICROUSD_PER_CENT) };
  }
  if (dimension === "tokens" && budget.limitTokens != null) {
    return { spent: budget.spentTokens, limit: budget.limitTokens, spentText: formatTokens(budget.spentTokens), limitText: formatTokens(budget.limitTokens) };
  }
  if (dimension === "runtime" && budget.limitRuntimeSeconds != null) {
    return { spent: budget.spentRuntimeMs, limit: budget.limitRuntimeSeconds * 1_000, spentText: formatRuntime(budget.spentRuntimeMs), limitText: formatRuntime(budget.limitRuntimeSeconds * 1_000) };
  }
  return undefined;
}

const DIMENSIONS: { dimension: SpendDimension; label: string }[] = [
  { dimension: "usd", label: "Spend" },
  { dimension: "tokens", label: "Tokens" },
  { dimension: "runtime", label: "Runtime" },
];

/**
 * One meter per dimension that has a limit anywhere, against the scope it
 * is closest to exhausting. A limit of zero is exhausted from the start.
 */
export function spendMeters(budgets: FactoryScopeSpend[]): SpendMeter[] {
  return DIMENSIONS.flatMap(({ dimension, label }) => {
    let tightest: { budget: FactoryScopeSpend; reading: Reading; fraction: number } | undefined;
    for (const budget of budgets) {
      const read = reading(budget, dimension);
      if (!read) continue;
      const fraction = read.limit <= 0 ? 1 : read.spent / read.limit;
      if (!tightest || fraction > tightest.fraction) tightest = { budget, reading: read, fraction };
    }
    if (!tightest) return [];
    return [{
      dimension,
      label,
      scope: tightest.budget.scope,
      monthly: tightest.budget.monthly,
      fraction: tightest.fraction,
      level: spendLevel(tightest.fraction),
      spent: tightest.reading.spentText,
      limit: tightest.reading.limitText,
    }];
  });
}

/** What the run spent, whether or not anything limits it. */
export function runSpend(cockpit: RunCockpitResult): { usd: string; tokens: string; runtime: string } {
  const run = cockpit.budgets.find(budget => budget.scope === "run");
  return {
    usd: formatUsd(run?.spentMicrousd ?? 0),
    tokens: formatTokens(run?.spentTokens ?? 0),
    runtime: formatRuntime(run?.spentRuntimeMs ?? 0),
  };
}

/** The repository a task's pull request lives in, when it names one. */
export function repoLabel(task: FactoryTask): string | undefined {
  if (task.repoId) return task.repoId;
  const match = task.prUrl?.match(/^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/);
  return match?.[1];
}

/** Whether the run takes Pause, Resume or Stop now. */
export function runControls(cockpit: RunCockpitResult): { pause: boolean; resume: boolean; stop: boolean } {
  const { stage, overlay } = cockpit.run;
  const live = stage !== "done" && overlay !== "stopped" && overlay !== "failed";
  return { pause: live && overlay === "running", resume: live && overlay === "paused", stop: live };
}
