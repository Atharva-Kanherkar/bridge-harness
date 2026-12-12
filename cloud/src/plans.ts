/**
 * Agent plans a seat can be on (#1431). Prices are not here: list prices
 * change, so an admin enters what the organization pays.
 */

/** The harnesses a seat can be for: the ones ingest knows. */
export const SEAT_HARNESSES = ["claude", "codex", "opencode", "cursor", "pi", "grok", "antigravity", "gemini", "other"] as const;
export type SeatHarness = (typeof SEAT_HARNESSES)[number];

/** Named plans per harness. Every harness also takes `other`, with a label. */
export const PLANS: Partial<Record<SeatHarness, readonly string[]>> = {
  claude: ["pro", "max5x", "max20x", "team_standard", "team_premium", "enterprise"],
  codex: ["chatgpt_plus", "chatgpt_pro", "chatgpt_business", "chatgpt_enterprise"],
};

export const OTHER_PLAN = "other";

export const BILLING_SOURCES = ["org_admin_plan", "company_card", "reimbursed", "personal", "other"] as const;
export type BillingSource = (typeof BILLING_SOURCES)[number];

export const isSeatHarness = (value: unknown): value is SeatHarness =>
  typeof value === "string" && (SEAT_HARNESSES as readonly string[]).includes(value);

export const isBillingSource = (value: unknown): value is BillingSource =>
  typeof value === "string" && (BILLING_SOURCES as readonly string[]).includes(value);

/** The plans `harness` takes, `other` last. */
export const plansFor = (harness: SeatHarness): string[] => [...(PLANS[harness] ?? []), OTHER_PLAN];

export const isPlanFor = (harness: SeatHarness, plan: unknown): plan is string =>
  typeof plan === "string" && plansFor(harness).includes(plan);

const named = (plan: string) => ({ plan, plan_label: null });

/**
 * The plan a Mac's plan reading suggests. Claude Code reports "Pro", "Max",
 * "Max (5x)", "Max (20x)", "Team" or "Enterprise"; Codex reports its account's
 * `planType` ("plus", "pro", "team", "business", "enterprise"). Anything else
 * is `other`, labeled with what the Mac sent.
 */
export function suggestedPlan(harness: string, reading: string): { plan: string; plan_label: string | null } {
  const text = reading.trim().toLowerCase().replace(/\s+/g, " ");
  if (harness === "claude") {
    if (text === "pro") return named("pro");
    if (text === "max (20x)" || text === "max 20x" || text === "max20x") return named("max20x");
    if (text === "max" || text === "max (5x)" || text === "max 5x" || text === "max5x") return named("max5x");
    if (text === "team") return named("team_standard");
    if (text === "enterprise") return named("enterprise");
  }
  if (harness === "codex") {
    if (text === "plus") return named("chatgpt_plus");
    if (text === "pro") return named("chatgpt_pro");
    if (text === "team" || text === "business") return named("chatgpt_business");
    if (text === "enterprise") return named("chatgpt_enterprise");
  }
  return { plan: OTHER_PLAN, plan_label: reading.trim().slice(0, 64) || null };
}
