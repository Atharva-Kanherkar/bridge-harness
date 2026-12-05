import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { FactoryPolicy, FactoryTier } from "../api";

/**
 * The organization's locked Bridge Factory rules. Every Factory run in the
 * organization, its teams and the people it manages merges them as its
 * top layer: no team, repository or Blueprint may ask for more.
 */

export const TIERS: { value: FactoryTier; label: string }[] = [
  { value: "l0", label: "L0, suggest only" },
  { value: "l1", label: "L1, draft pull requests" },
  { value: "l2", label: "L2, a person approves merges" },
  { value: "l3", label: "L3, merges low-risk work" },
  { value: "l4", label: "L4, merges what policy allows" },
];

/** Model providers Factory routes to, as their ids read in the policy. */
export const PROVIDERS: { id: string; label: string }[] = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "google", label: "Google" },
  { id: "mistral", label: "Mistral" },
  { id: "xai", label: "xAI" },
  { id: "deepseek", label: "DeepSeek" },
];

export const MAX_BUDGET_DOLLARS = 1_000_000;
export const MAX_PARALLEL_TASKS = 64;

const providerLabel = (id: string) => PROVIDERS.find((item) => item.id === id)?.label ?? id;
const tierName = (tier: FactoryTier) => tier.toUpperCase();
const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US")}`;

function listWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? "no provider";
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** The rules that differ, as the PATCH sends them. */
export function factoryChanges(before: FactoryPolicy, after: FactoryPolicy): Partial<FactoryPolicy> {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(after) as (keyof FactoryPolicy)[]) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) patch[key] = after[key];
  }
  return patch as Partial<FactoryPolicy>;
}

/** What a change means for Factory runs, one sentence per rule. */
export function factorySentences(patch: Partial<FactoryPolicy>): string[] {
  const out: string[] = [];
  if ("max_tier" in patch) {
    out.push(
      patch.max_tier
        ? `Factory runs may not go above ${tierName(patch.max_tier)}. A run asking for more is refused before it starts.`
        : "Factory runs may use any autonomy tier their teams allow.",
    );
  }
  const requirement = (on: boolean | undefined, yes: string, no: string) => {
    if (on === true) out.push(yes);
    else if (on === false) out.push(`${no} unless a team or repository asks for it.`);
  };
  requirement(patch.ci_required, "Every Factory task needs passing CI.", "Factory tasks no longer need passing CI");
  requirement(
    patch.cross_family_verification,
    "A Factory task's verifier must come from another model family than its builder.",
    "A verifier may come from the builder's own model family",
  );
  requirement(
    patch.require_human_blueprint_approval,
    "A person approves every Factory Blueprint.",
    "Blueprints no longer need a person's approval",
  );
  if ("allow_consumer_subscriptions" in patch) {
    if (patch.allow_consumer_subscriptions === true) {
      out.push("Factory runs and runners may use consumer subscriptions.");
    } else if (patch.allow_consumer_subscriptions === false) {
      out.push("Factory runs may not use consumer subscriptions, and runners that declare one are refused.");
    } else {
      out.push("No organization rule on consumer subscriptions for runs. Runners that declare one are still refused.");
    }
  }
  if ("max_budget_usd_cents" in patch) {
    out.push(
      patch.max_budget_usd_cents
        ? `No Factory run may budget more than ${dollars(patch.max_budget_usd_cents)}.`
        : "Factory runs have no organization budget cap.",
    );
  }
  if ("max_parallel_tasks" in patch) {
    out.push(
      patch.max_parallel_tasks
        ? `At most ${patch.max_parallel_tasks} tasks of a Factory run work at once.`
        : "No organization limit on a Factory run's parallel tasks.",
    );
  }
  if ("allowed_providers" in patch) {
    out.push(
      patch.allowed_providers
        ? `Factory runs may only use models from ${listWords(patch.allowed_providers.map(providerLabel))}.`
        : "Factory runs may use models from any provider.",
    );
  }
  return out;
}

/** Why the rules cannot be saved as they are, if they cannot. */
export function factoryProblems(rules: FactoryPolicy): string[] {
  const out: string[] = [];
  const budget = rules.max_budget_usd_cents;
  if (budget !== null && !(Number.isSafeInteger(budget) && budget >= 100 && budget <= MAX_BUDGET_DOLLARS * 100)) {
    out.push(`The budget cap is a whole number of dollars from 1 to ${MAX_BUDGET_DOLLARS.toLocaleString("en-US")}.`);
  }
  const parallel = rules.max_parallel_tasks;
  if (parallel !== null && !(Number.isSafeInteger(parallel) && parallel >= 1 && parallel <= MAX_PARALLEL_TASKS)) {
    out.push(`Parallel tasks is a whole number from 1 to ${MAX_PARALLEL_TASKS}.`);
  }
  if (rules.allowed_providers?.length === 0) out.push("Choose at least one model provider, or allow all of them.");
  return out;
}

function Row({ title, sentence, children }: { title: string; sentence: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-4">
      <div className="min-w-0 basis-96">
        <h3 className="text-ui font-medium">{title}</h3>
        <p className="mt-1 text-meta text-muted-foreground">{sentence}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** A whole number from an input, `null` when it is empty, `NaN` when it is not a whole number. */
function wholeNumber(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isInteger(value) ? value : Number.NaN;
}

const numberText = (value: number | null) => (value === null || Number.isNaN(value) ? "" : String(value));

export function FactorySection({ rules, onChange }: { rules: FactoryPolicy; onChange: (next: FactoryPolicy) => void }) {
  const set = (change: Partial<FactoryPolicy>) => onChange({ ...rules, ...change });
  const chosen = rules.allowed_providers;
  const listed = [...PROVIDERS.map((item) => item.id), ...(chosen ?? []).filter((id) => !PROVIDERS.some((item) => item.id === id))];
  const budgetDollars = rules.max_budget_usd_cents === null ? null : rules.max_budget_usd_cents / 100;
  return (
    <section aria-labelledby="factory-policy-title" className="mt-8">
      <h2 id="factory-policy-title" className="text-ui font-semibold">
        Bridge Factory
      </h2>
      <p className="mt-1 mb-3 text-ui text-muted-foreground">
        Rules every Factory run in the organization follows. A team, repository or Blueprint may ask for less, never for more.
      </p>
      <div className="divide-y divide-border rounded-card border border-border">
        <Row title="Tier ceiling" sentence="The most autonomy any run may have. A run asking for more is refused and audited.">
          <SelectField
            label="Tier ceiling"
            value={rules.max_tier ?? "none"}
            onChange={(value) => set({ max_tier: value === "none" ? null : (value as FactoryTier) })}
            options={[{ value: "none", label: "No ceiling" }, ...TIERS]}
          />
        </Row>
        <Row title="CI required" sentence="A task is verified only once its repository's CI passes.">
          <Switch aria-label="CI required" checked={rules.ci_required} onCheckedChange={(on) => set({ ci_required: on })} />
        </Row>
        <Row
          title="Cross-family verification"
          sentence="The model that checks a task's work comes from another family than the one that built it."
        >
          <Switch
            aria-label="Cross-family verification"
            checked={rules.cross_family_verification}
            onCheckedChange={(on) => set({ cross_family_verification: on })}
          />
        </Row>
        <Row title="Human Blueprint approval" sentence="A person approves every Blueprint before work starts, at any tier.">
          <Switch
            aria-label="Human Blueprint approval"
            checked={rules.require_human_blueprint_approval}
            onCheckedChange={(on) => set({ require_human_blueprint_approval: on })}
          />
        </Row>
        <Row
          title="Consumer subscriptions"
          sentence="Personal plans such as Claude Max or ChatGPT Plus. Runners that declare one are admitted only when this allows them."
        >
          <SelectField
            label="Consumer subscriptions"
            value={rules.allow_consumer_subscriptions === null ? "none" : rules.allow_consumer_subscriptions ? "allowed" : "refused"}
            onChange={(value) => set({ allow_consumer_subscriptions: value === "none" ? null : value === "allowed" })}
            options={[
              { value: "none", label: "No rule" },
              { value: "allowed", label: "Allowed" },
              { value: "refused", label: "Not allowed" },
            ]}
          />
        </Row>
        <Row title="Budget cap" sentence="The most any one run may budget, in dollars. Empty for no cap.">
          <Input
            aria-label="Budget cap in dollars"
            className="w-36"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_BUDGET_DOLLARS}
            placeholder="No cap"
            value={numberText(budgetDollars)}
            onChange={(event) => {
              const value = wholeNumber(event.target.value);
              set({ max_budget_usd_cents: value === null ? null : value * 100 });
            }}
          />
        </Row>
        <Row title="Parallel tasks" sentence="The most tasks of one run that work at once. Empty for no limit.">
          <Input
            aria-label="Parallel tasks"
            className="w-36"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_PARALLEL_TASKS}
            placeholder="No limit"
            value={numberText(rules.max_parallel_tasks)}
            onChange={(event) => set({ max_parallel_tasks: wholeNumber(event.target.value) })}
          />
        </Row>
        <Row title="Model providers" sentence="Where runs may send work. A stage routed to a provider left out is refused.">
          <div className="flex flex-col gap-3">
            <SelectField
              label="Model providers"
              value={chosen ? "some" : "all"}
              onChange={(value) => set({ allowed_providers: value === "all" ? null : [...PROVIDERS.map((item) => item.id)].sort() })}
              options={[
                { value: "all", label: "Every provider" },
                { value: "some", label: "Only the providers chosen" },
              ]}
            />
            {chosen ? (
              <div className="flex flex-col gap-2" role="group" aria-label="Providers runs may use">
                {listed.map((id) => (
                  <label key={id} className="flex items-center gap-2 text-ui">
                    <Checkbox
                      checked={chosen.includes(id)}
                      onCheckedChange={(checked) =>
                        set({ allowed_providers: (checked ? [...chosen, id] : chosen.filter((item) => item !== id)).sort() })
                      }
                    />
                    {providerLabel(id)}
                  </label>
                ))}
              </div>
            ) : null}
          </div>
        </Row>
      </div>
    </section>
  );
}
