import type { LimitRecoveryView } from "./protocol/generated/protocol";
import type { AdapterDescriptor } from "./types";
import { friendlyError } from "./errors";

/** What the chat banner says about a usage-limit recovery, or nothing. */
export type LimitRecoveryNotice = {
  tone: "waiting" | "problem" | "switched";
  text: string;
  /** Resume now and Cancel apply only while Bridge is still waiting. */
  actionable: boolean;
};

/** "Claude", from the catalog when it knows the harness. */
export function harnessLabel(target: Pick<LimitRecoveryView["target"], "harness"> | null | undefined, adapters: AdapterDescriptor[]): string | null {
  const id = target?.harness?.trim();
  if (!id) return null;
  return adapters.find(item => item.id === id)?.label ?? id;
}

/** "Claude · Opus 4.7", from the catalog when it knows the model. */
export function targetLabel(target: LimitRecoveryView["target"], adapters: AdapterDescriptor[]): string {
  const adapter = adapters.find(item => item.id === target.harness);
  const harness = adapter?.label ?? target.harness ?? "the backup";
  const model = target.model ? adapter?.models.find(item => item.id === target.model)?.label ?? target.model : "default model";
  return `${harness} · ${model}`;
}

/** "in 3 h 20 min", "in 4 min", "in under a minute". */
export function untilText(due: Date, now: Date): string {
  const minutes = Math.ceil((due.getTime() - now.getTime()) / 60_000);
  if (minutes <= 1) return "in under a minute";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `in ${hours} h ${rest} min` : `in ${hours} h`;
}

export function limitRecoveryNotice(view: LimitRecoveryView | null | undefined, adapters: AdapterDescriptor[], now: Date, locale?: string): LimitRecoveryNotice | null {
  if (!view) return null;
  const from = harnessLabel(view.from, adapters);
  switch (view.state) {
    case "pending": {
      if (view.switchesModel) {
        const target = targetLabel(view.target, adapters);
        if (from) {
          const verb = view.mode === "failover" ? "Failing over" : "Switching";
          return { tone: "waiting", text: `${from} hit its usage limit. ${verb} to ${target}…`, actionable: true };
        }
        return { tone: "waiting", text: `Usage limit reached. Switching to ${target}…`, actionable: true };
      }
      const due = new Date(view.dueAt);
      const clock = due.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
      const why = view.resetAt ? "when the limit resets" : "to check whether the limit has cleared";
      return { tone: "waiting", text: `Usage limit reached. Bridge continues this chat at ${clock} (${untilText(due, now)}), ${why}.`, actionable: true };
    }
    case "acting": {
      if (!view.switchesModel) return { tone: "waiting", text: "Continuing after the usage limit", actionable: false };
      const target = targetLabel(view.target, adapters);
      return {
        tone: "waiting",
        text: from ? `${from} hit its usage limit. Switching to ${target} and continuing` : `Switching to ${target} and continuing`,
        actionable: false,
      };
    }
    case "done": {
      if (!view.switchesModel || view.attempts <= 0) return null;
      const target = targetLabel(view.target, adapters);
      const signal = view.signal?.trim();
      const lead = from
        ? `${from} hit its usage limit${signal && signal !== "usage limit" ? ` (${signal})` : ""}.`
        : `Usage limit reached${signal && signal !== "usage limit" ? ` (${signal})` : ""}.`;
      return { tone: "switched", text: `${lead} Switched to ${target} and continued.`, actionable: false };
    }
    case "paused": {
      const detail = view.outcome?.trim() || "Enable another harness in Settings, switch models manually, or wait for the limit to reset.";
      const lead = from ? `${from} hit its usage limit and failover paused.` : "Usage limit reached and failover paused.";
      return { tone: "problem", text: `${lead} ${detail}`, actionable: false };
    }
    case "failed":
      return { tone: "problem", text: `Bridge could not continue this chat after the usage limit. ${friendlyError(view.outcome, "Send a message to try again.")}`, actionable: false };
    case "gave_up":
      return { tone: "problem", text: `The usage limit kept coming back (${view.attempts} times), so Bridge stopped retrying. Send a message to continue.`, actionable: false };
    default:
      return null;
  }
}
