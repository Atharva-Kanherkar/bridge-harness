import bundled from "../../../src-tauri/bridge-core/src/usage_rates.json";
import type { Cost, Tokens } from "../org-telemetry";

/**
 * A turn priced the way the Mac prices one it imports
 * (`bridge_core::usage_pricing`): from the same `usage_rates.json`, imported
 * here rather than copied, so the two cannot drift. Rates are micro-USD per
 * million tokens; a turn's cost is the sum of tokens × rate, rounded half up
 * once on the total. A model with no rate stays unpriced, never $0.
 */

interface RawRate {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelRate {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Never priced: `<synthetic>` was never billed, and bare family names are ambiguous across generations. */
const UNPRICEABLE = new Set(["<synthetic>", "synthetic", "opus", "sonnet", "haiku", "fable"]);

const normalize = (model: string) => model.trim().toLowerCase();
const bareName = (key: string) => key.slice(key.lastIndexOf("/") + 1);
const stripVariant = (key: string) => {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
};

const sameRate = (left: ModelRate, right: ModelRate) =>
  left.input === right.input && left.output === right.output && left.cacheRead === right.cacheRead && left.cacheWrite === right.cacheWrite;

function buildTable(raw: Record<string, RawRate>) {
  const rates = new Map<string, ModelRate>();
  for (const [name, rate] of Object.entries(raw)) {
    const key = normalize(name);
    if (key === "") continue;
    rates.set(key, { input: rate.input, output: rate.output, cacheRead: rate.cacheRead ?? rate.input, cacheWrite: rate.cacheWrite ?? rate.input });
  }
  // A bare name is an alias only when no canonical entry has it and every qualified entry agrees on the rate.
  const candidates = new Map<string, ModelRate | null>();
  for (const [key, rate] of rates) {
    const bare = bareName(key);
    if (bare === "" || bare === key || rates.has(bare)) continue;
    const held = candidates.get(bare);
    if (held === undefined) candidates.set(bare, rate);
    else if (held !== null && !sameRate(held, rate)) candidates.set(bare, null);
  }
  const aliases = new Map<string, ModelRate>();
  for (const [bare, rate] of candidates) if (rate !== null) aliases.set(bare, rate);
  return { rates, aliases };
}

const TABLE = buildTable((bundled as { rates: Record<string, RawRate> }).rates);

export function lookupRate(model: string): ModelRate | null {
  const key = stripVariant(normalize(model));
  const bare = bareName(key);
  if (bare === "" || UNPRICEABLE.has(bare)) return null;
  return TABLE.rates.get(key) ?? TABLE.aliases.get(key) ?? TABLE.rates.get(bare) ?? TABLE.aliases.get(bare) ?? null;
}

const tokenCount = (value: number | undefined) => BigInt(Math.max(0, value ?? 0));

/** Σ tokens × rate in micro-USD, rounded half up once on the total. */
export function listCost(rate: ModelRate, tokens: Tokens): number {
  const total =
    tokenCount(tokens.uncached_input) * BigInt(rate.input) +
    tokenCount(tokens.cache_read) * BigInt(rate.cacheRead) +
    tokenCount(tokens.cache_write) * BigInt(rate.cacheWrite) +
    tokenCount(tokens.output) * BigInt(rate.output);
  return Number((total + 500_000n) / 1_000_000n);
}

/**
 * A turn's cost, shaped as the Mac sends it (`team_telemetry/sources.rs`
 * `cost_of`): what the harness reported, and beside it the list price for
 * its model whenever there is one. Rollups sum the two apart and a read picks
 * one per row, so a turn missing the list price would drop out of a row whose
 * other turns have it. No count to price is an unknown cost, not a $0 one.
 */
export function turnCost(model: string | undefined, tokens: Tokens, reportedMicrousd: number | undefined): Cost | undefined {
  const rate = model === undefined || Object.keys(tokens).length === 0 ? null : lookupRate(model);
  const estimated = rate === null ? undefined : listCost(rate, tokens);
  if (reportedMicrousd !== undefined) {
    return { reported_microusd: reportedMicrousd, ...(estimated === undefined ? {} : { estimated_microusd: estimated }), price_source: "provider_reported" };
  }
  if (estimated === undefined) return undefined;
  return { estimated_microusd: estimated, price_source: "model_priced" };
}
