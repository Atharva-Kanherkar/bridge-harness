export const SEAT_HARNESSES = ["claude", "codex", "opencode", "cursor", "pi", "grok", "antigravity", "gemini", "other"] as const;
export type SeatHarness = (typeof SEAT_HARNESSES)[number];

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

export const plansFor = (harness: SeatHarness): string[] => [...(PLANS[harness] ?? []), OTHER_PLAN];

export const isPlanFor = (harness: SeatHarness, plan: unknown): plan is string =>
  typeof plan === "string" && plansFor(harness).includes(plan);

const named = (plan: string) => ({ plan, plan_label: null });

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

export const PLAN_NAMES: Record<string, string> = {
  pro: "Pro",
  max5x: "Max 5x",
  max20x: "Max 20x",
  team_standard: "Team Standard",
  team_premium: "Team Premium",
  enterprise: "Enterprise",
  chatgpt_plus: "ChatGPT Plus",
  chatgpt_pro: "ChatGPT Pro",
  chatgpt_business: "ChatGPT Business",
  chatgpt_enterprise: "ChatGPT Enterprise",
};

export const PLAN_RATIOS: Partial<Record<SeatHarness, Record<string, number>>> = {
  claude: { pro: 1, max5x: 5, max20x: 20, team_standard: 1.25, team_premium: 6.25 },
};

export const NEXT_PLAN_UP: Partial<Record<SeatHarness, Record<string, string>>> = {
  claude: { pro: "max5x", max5x: "max20x", team_standard: "team_premium" },
  codex: { chatgpt_plus: "chatgpt_pro" },
};

export const NEXT_PLAN_DOWN: Partial<Record<SeatHarness, Record<string, string>>> = {
  claude: { max20x: "max5x", max5x: "pro", team_premium: "team_standard" },
};

export const planRatio = (harness: string, plan: string): number | null =>
  isSeatHarness(harness) ? (PLAN_RATIOS[harness]?.[plan] ?? null) : null;
