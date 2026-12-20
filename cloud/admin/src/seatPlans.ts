export const SEAT_HARNESSES = ["claude", "codex", "opencode", "cursor", "pi", "grok", "antigravity", "gemini", "other"] as const;

export const OTHER_PLAN = "other";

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

export const planOptions = (harness: string) => [
  ...Object.entries(PLAN_LABELS[harness] ?? {}).map(([value, label]) => ({ value, label })),
  { value: OTHER_PLAN, label: "Other" },
];

export const planName = (seat: { harness: string; plan: string; plan_label: string | null }) =>
  seat.plan === OTHER_PLAN ? (seat.plan_label ?? "Other") : (PLAN_LABELS[seat.harness]?.[seat.plan] ?? seat.plan);

const USD = /^(0|[1-9]\d{0,4})(?:\.(\d{1,2}))?$/;

export function dollarsToMicro(text: string): number | null {
  const match = USD.exec(text.trim().replace(/^\$\s*/, ""));
  if (!match) return null;
  const micro = (Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"))) * 10_000;
  return micro <= 10_000_000_000 ? micro : null;
}

export const microToDollars = (micro: number) => {
  const cents = Math.round(micro / 10_000);
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
};

export const SEAT_CSV_HEADER = "email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note";

export const SEAT_CSV_TEMPLATE = `${SEAT_CSV_HEADER}\r\nada@example.com,claude,max20x,200,company_card,PO-1042,2026-12-01,Grace Hopper,Platform team\r\n`;
