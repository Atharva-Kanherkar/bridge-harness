/**
 * Seat plans as the console names them (#1431). The plan ids mirror
 * `cloud/src/plans.ts`; `seatPlans.test.ts` fails when the two drift.
 */

export const SEAT_HARNESSES = ["claude", "codex", "opencode", "cursor", "pi", "grok", "antigravity", "gemini", "other"] as const;

export const OTHER_PLAN = "other";

/** Named plans per harness, in order; every harness also takes Other. */
export const PLAN_LABELS: Record<string, Record<string, string>> = {
  claude: {
    pro: "Pro",
    max5x: "Max 5x",
    max20x: "Max 20x",
    team_standard: "Team Standard",
    team_premium: "Team Premium",
    enterprise: "Enterprise",
  },
  codex: {
    chatgpt_plus: "ChatGPT Plus",
    chatgpt_pro: "ChatGPT Pro",
    chatgpt_business: "ChatGPT Business",
    chatgpt_enterprise: "ChatGPT Enterprise",
  },
};

export const BILLING_SOURCE_LABELS: Record<string, string> = {
  org_admin_plan: "Organization plan",
  company_card: "Company card",
  reimbursed: "Reimbursed",
  personal: "Paid personally",
  other: "Other",
};

/** The plans `harness` takes as select options, Other last. */
export const planOptions = (harness: string) => [
  ...Object.entries(PLAN_LABELS[harness] ?? {}).map(([value, label]) => ({ value, label })),
  { value: OTHER_PLAN, label: "Other" },
];

/** A seat's plan in words: the named plan, or an other plan's own label. */
export const planName = (seat: { harness: string; plan: string; plan_label: string | null }) =>
  seat.plan === OTHER_PLAN ? (seat.plan_label ?? "Other") : (PLAN_LABELS[seat.harness]?.[seat.plan] ?? seat.plan);

const USD = /^(0|[1-9]\d{0,4})(?:\.(\d{1,2}))?$/;

/** Dollars with at most two decimals as micro-dollars, or null. "$" and spaces are allowed around it. */
export function dollarsToMicro(text: string): number | null {
  const match = USD.exec(text.trim().replace(/^\$\s*/, ""));
  if (!match) return null;
  const micro = (Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"))) * 10_000;
  return micro <= 10_000_000_000 ? micro : null;
}

/** Micro-dollars as the dollars an input shows, such as "200" or "19.99". */
export const microToDollars = (micro: number) => {
  const cents = Math.round(micro / 10_000);
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
};

/** The columns a seat CSV has, in order (`cloud/src/seat-csv.ts`). */
export const SEAT_CSV_HEADER = "email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note";

/** The CSV a new import starts from: the header and one example row. */
export const SEAT_CSV_TEMPLATE = `${SEAT_CSV_HEADER}\r\nada@example.com,claude,max20x,200,company_card,PO-1042,2026-12-01,Grace Hopper,Platform team\r\n`;
