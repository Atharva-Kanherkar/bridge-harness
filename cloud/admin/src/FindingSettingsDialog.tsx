import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { type Api, ApiError, type FindingRule, type FindingSettings, type FindingSettingsView } from "./api";
import { RULE_LABELS } from "./findings";
import { dollarsToMicro, microToDollars } from "./seatPlans";
import { AppLink, Notice } from "./ui";

/** The "Needs attention" rules (#1439): which are on, how strict, and which send an alert. Org owners and admins only. */

type NumberKey = Exclude<keyof FindingSettings, "off" | "alerts">;

const RULES: { rule: FindingRule; what: string; fields: { key: NumberKey; label: string }[] }[] = [
  { rule: "login_expired", what: "Someone's last turn failed on sign-in and nothing has worked since.", fields: [] },
  { rule: "provider_down", what: "Several people's last turns failed at the same provider in the last 2 hours.", fields: [{ key: "outage_people", label: "People" }] },
  { rule: "limit_days", what: "Someone ran out of their plan on several of the last 7 days.", fields: [{ key: "limit_days", label: "Days of 7" }] },
  {
    rule: "spend_jump",
    what: "Someone used far more in a day than they usually do, at list price.",
    fields: [
      { key: "spend_times", label: "Times the usual day" },
      { key: "spend_floor_microusd", label: "And at least (USD)" },
    ],
  },
  {
    rule: "tool_failing",
    what: "An MCP server fails for several people since yesterday.",
    fields: [
      { key: "tool_min_calls", label: "Calls" },
      { key: "tool_fail_percent", label: "Failed (%)" },
      { key: "tool_people", label: "People" },
    ],
  },
  {
    rule: "harness_silent",
    what: "An agent people used sends nothing for full working days.",
    fields: [
      { key: "silent_people", label: "People who used it" },
      { key: "silent_days", label: "Working days" },
    ],
  },
  { rule: "person_silent", what: "Someone active most days sends nothing for full working days.", fields: [{ key: "person_silent_days", label: "Working days" }] },
];

const FIELDS = RULES.flatMap((item) => item.fields.map((field) => ({ ...field, rule: item.rule })));

const shown = (key: NumberKey, value: number) => (key === "spend_floor_microusd" ? microToDollars(value) : String(value));

/** A field's text as its stored number, or null when it is not one. */
function stored(key: NumberKey, text: string): number | null {
  if (key === "spend_floor_microusd") return dollarsToMicro(text);
  return /^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : null;
}

const fieldName = (key: string) => {
  const field = FIELDS.find((item) => item.key === key);
  return field ? `${RULE_LABELS[field.rule]}, ${field.label.toLowerCase()}` : null;
};

/** A refused field by its name on this form. */
function words(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.code !== "bad_request" || !error.detail) return error;
  const [path, ...rest] = error.detail.split(": ");
  const name = fieldName(path?.replace(/^body\./, "") ?? "");
  return name ? `${name}: ${rest.join(": ")}.` : error.detail;
}

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item) => b.includes(item));

export function FindingSettingsDialog({
  api,
  orgId,
  needsActivity,
  onClose,
  onSaved,
}: {
  api: Api;
  orgId: string;
  needsActivity: FindingRule[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [loaded, setLoaded] = useState<FindingSettingsView | null>(null);
  const [numbers, setNumbers] = useState<Record<string, string>>({});
  const [off, setOff] = useState<FindingRule[]>([]);
  const [alerts, setAlerts] = useState<FindingRule[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    api.findingSettings(orgId).then(
      (answer) => {
        if (!live) return;
        setLoaded(answer);
        setNumbers(Object.fromEntries(FIELDS.map(({ key }) => [key, shown(key, answer.settings[key])])));
        setOff(answer.settings.off);
        setAlerts(answer.settings.alerts);
      },
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, orgId]);

  const submit = async () => {
    if (busy || !loaded) return;
    // Only what changed, so the audit log says what did.
    const patch: Partial<FindingSettings> = {};
    for (const { key } of FIELDS) {
      const value = stored(key, numbers[key] ?? "");
      if (value === null) return setError(`${fieldName(key)}: ${key === "spend_floor_microusd" ? "dollars, such as 20" : "a whole number"}.`);
      if (value !== loaded.settings[key]) patch[key] = value;
    }
    if (!same(off, loaded.settings.off)) patch.off = off;
    if (!same(alerts, loaded.settings.alerts)) patch.alerts = alerts;
    if (Object.keys(patch).length === 0) return onClose();
    setBusy(true);
    setError(null);
    try {
      await api.updateFindingSettings(orgId, patch);
      onSaved();
    } catch (failure) {
      setError(words(failure));
      setBusy(false);
    }
  };

  const flip = (list: FindingRule[], rule: FindingRule, on: boolean) => (on ? [...list.filter((item) => item !== rule), rule] : list.filter((item) => item !== rule));

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-xl">
        <form
          noValidate
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Needs attention rules</DialogTitle>
            <DialogDescription>Checked every hour, and as soon as you save. An alert goes to the digest channels when a rule finds something new.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {loaded ? (
              <>
                {loaded.channels === 0 ? (
                  <p className="text-ui text-muted-foreground">
                    There is no digest channel yet, so no alert can be sent.{" "}
                    <AppLink href={`/${orgId}/insights`} className="underline underline-offset-2">
                      Add one in Insights
                    </AppLink>
                  </p>
                ) : null}
                <ul aria-label="Rules" className="flex flex-col divide-y divide-border">
                  {RULES.map(({ rule, what, fields }) => {
                    const on = !off.includes(rule);
                    return (
                      <li key={rule} data-rule={rule} className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0">
                        <div className="flex items-start justify-between gap-4">
                          <div className="min-w-0">
                            <h3 className="flex flex-wrap items-center gap-2 text-ui font-medium">
                              {RULE_LABELS[rule]}
                              {needsActivity.includes(rule) ? <Badge variant="muted">Needs Activity</Badge> : null}
                            </h3>
                            <p className="mt-0.5 text-meta text-muted-foreground">{what}</p>
                          </div>
                          <Switch aria-label={`Check: ${RULE_LABELS[rule]}`} checked={on} onCheckedChange={(next) => setOff(flip(off, rule, !next))} />
                        </div>
                        {on ? (
                          <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
                            {fields.map(({ key, label }) => (
                              <div key={key} className="flex w-36 flex-col gap-1.5">
                                <Label htmlFor={`finding-${key}`}>{label}</Label>
                                <Input
                                  id={`finding-${key}`}
                                  inputMode={key === "spend_floor_microusd" ? "decimal" : "numeric"}
                                  autoComplete="off"
                                  aria-describedby={`finding-${key}-default`}
                                  value={numbers[key] ?? ""}
                                  onChange={(event) => setNumbers((all) => ({ ...all, [key]: event.target.value }))}
                                />
                                <p id={`finding-${key}-default`} className="text-meta text-muted-foreground">
                                  Default {shown(key, loaded.defaults[key])}
                                </p>
                              </div>
                            ))}
                            <div className="flex w-full items-center gap-2 text-ui">
                              <Switch id={`finding-alert-${rule}`} aria-label={`Alert: ${RULE_LABELS[rule]}`} checked={alerts.includes(rule)} onCheckedChange={(next) => setAlerts(flip(alerts, rule, next))} />
                              <span>Send an alert</span>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : error ? null : (
              <SkeletonRegion label="Reading the rules">
                <SkeletonRows rows={5} />
              </SkeletonRegion>
            )}
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || loaded === null} className={pendingClass(busy) || undefined}>
              Save rules
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
