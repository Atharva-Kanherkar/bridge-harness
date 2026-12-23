import { useEffect, useId, useState } from "react";
import { CircleAlert, PencilLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { SkeletonRegion, SkeletonText } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { friendlyError } from "../errors";
import type { AutoRunBlocked, AutoRunStage } from "../transcript/events";
import type { AutoSandboxOffer, AutoSandboxSetup } from "../types";

export type LoadSandbox = (planId: string) => Promise<AutoSandboxOffer>;

type RunIn = "sandbox" | "mac";

export interface SandboxChoice {
  /** Bridge still checks whether a sandbox can be used. */
  loading: boolean;
  offer?: AutoSandboxOffer;
  /** Why a sandbox cannot be used, for the person to read. */
  unavailable?: string;
  runIn: RunIn;
  setRunIn: (next: RunIn) => void;
  sites: string;
  setSites: (next: string) => void;
  install: string;
  setInstall: (next: string) => void;
  /** What to approve with: nothing for this computer. */
  setup?: AutoSandboxSetup;
}

function lines(text: string): string[] {
  return text.split("\n").map(line => line.trim()).filter(Boolean);
}

/** Where a pending plan will run. `undefined` when the host cannot be asked. */
export function useSandboxChoice(planId: string, pending: boolean, load?: LoadSandbox): SandboxChoice | undefined {
  const active = Boolean(load && planId && pending);
  const [answer, setAnswer] = useState<{ planId: string; offer?: AutoSandboxOffer; failure?: string }>();
  const [runIn, setRunIn] = useState<RunIn>("sandbox");
  const [sites, setSites] = useState("");
  const [install, setInstall] = useState("");

  useEffect(() => {
    if (!active || !load) return;
    let stale = false;
    load(planId).then(offer => {
      if (stale) return;
      setAnswer({ planId, offer });
      setRunIn(offer.unavailable ? "mac" : "sandbox");
      setSites(offer.setup.sites.join("\n"));
      setInstall(offer.setup.install.join("\n"));
    }, cause => {
      if (stale) return;
      setAnswer({ planId, failure: friendlyError(cause, "Couldn't check for a closed sandbox.") });
      setRunIn("mac");
    });
    return () => { stale = true; };
  }, [active, load, planId]);

  if (!active) return undefined;
  const current = answer?.planId === planId ? answer : undefined;
  return {
    loading: !current,
    offer: current?.offer,
    unavailable: current?.failure ?? current?.offer?.unavailable ?? undefined,
    runIn,
    setRunIn,
    sites,
    setSites,
    install,
    setInstall,
    setup: runIn === "sandbox" ? { sites: lines(sites), install: lines(install) } : undefined,
  };
}

/** The "Run in" part of a pending plan card. */
export function AutoSandboxChoice({ choice, disabled }: { choice: SandboxChoice; disabled: boolean }) {
  const [editing, setEditing] = useState(false);
  const id = useId();
  if (choice.loading) {
    return (
      <SkeletonRegion label="Checking where this plan can run">
        <SkeletonText lines={2} />
      </SkeletonRegion>
    );
  }
  const inSandbox = choice.runIn === "sandbox";
  const install = lines(choice.install);
  const sites = lines(choice.sites);
  const leftOut = choice.offer?.uncommittedFiles ?? 0;
  return (
    <div data-slot="auto-sandbox-choice" className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <h3 className="text-caption font-medium text-muted-foreground">Run in</h3>
        <Segmented<RunIn>
          label="Run in"
          value={choice.runIn}
          disabled={disabled}
          onChange={choice.setRunIn}
          options={[
            { value: "sandbox", label: "Closed sandbox", disabled: Boolean(choice.unavailable) },
            { value: "mac", label: "This Mac" },
          ]}
        />
      </div>
      <p className="text-caption text-muted-foreground">
        {inSandbox
          ? "The agent works on a copy with no internet. You get back a branch and a draft pull request."
          : "The agent works in this chat's folder with full access."}
      </p>
      {choice.unavailable && <p className="text-caption text-muted-foreground">{choice.unavailable}</p>}
      {inSandbox && leftOut > 0 && (
        <p className="flex items-start gap-1.5 text-caption text-foreground">
          <CircleAlert className="mt-px size-3.5 shrink-0 text-warning" strokeWidth={1.75} aria-hidden="true" />
          {leftOut === 1 ? "1 uncommitted file stays out." : `${leftOut} uncommitted files stay out.`} Commit first if the work needs {leftOut === 1 ? "it" : "them"}.
        </p>
      )}
      {inSandbox && !editing && (
        <div className="space-y-1.5 rounded-md border border-border bg-muted/20 px-2.5 py-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <h4 className="text-caption font-medium text-muted-foreground">Installs with</h4>
              {install.length === 0
                ? <p className="text-caption text-muted-foreground">Nothing. Bridge found no lockfile.</p>
                : install.map((command, index) => <code key={`${index}-${command}`} className="block font-mono text-caption wrap-anywhere text-foreground">{command}</code>)}
            </div>
            <Button variant="quiet" size="xs" disabled={disabled} onClick={() => setEditing(true)}>
              <PencilLine className="size-3" strokeWidth={1.75} aria-hidden="true" />
              Edit
            </Button>
          </div>
          {sites.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-caption font-medium text-muted-foreground">Sites open while installing</h4>
              <p className="font-mono text-caption wrap-anywhere text-foreground">{sites.join(", ")}</p>
            </div>
          )}
        </div>
      )}
      {inSandbox && editing && (
        <div className="space-y-2 rounded-md border border-border bg-muted/20 px-2.5 py-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}-install`}>Install commands, one per line</Label>
            <Textarea id={`${id}-install`} size="sm" spellCheck={false} disabled={disabled} value={choice.install} onChange={event => choice.setInstall(event.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-sites`}>Sites open while installing, one per line</Label>
            <Textarea id={`${id}-sites`} size="sm" spellCheck={false} disabled={disabled} value={choice.sites} onChange={event => choice.setSites(event.target.value)} />
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="xs" onClick={() => setEditing(false)}>Done</Button>
            <span className="text-caption text-muted-foreground">Bridge remembers this for the repository.</span>
          </div>
        </div>
      )}
    </div>
  );
}

export const STAGE_LABEL: Record<AutoRunStage, string> = {
  waitingForMemory: "Waiting for memory. Other sandboxes are using it.",
  creating: "Creating the sandbox",
  installing: "Installing the repository",
  closing: "Closing the network",
  working: "The agent is working offline",
  saving: "Saving the result",
};

/** What a finished sandbox run could not do. */
export function AutoRunReport({ deliveryError, blocked }: { deliveryError?: string; blocked?: AutoRunBlocked }) {
  if (!deliveryError && !blocked) return null;
  return (
    <ul data-slot="auto-run-report" className="space-y-1 text-caption text-muted-foreground">
      {deliveryError && <li className="wrap-anywhere"><span className="font-medium text-foreground">No pull request:</span> {deliveryError}</li>}
      {blocked?.failedInstalls.map((install, index) => (
        <li key={`${index}-${install.command}`} className="wrap-anywhere">
          <span className="font-medium text-foreground">Did not install:</span> <code className="font-mono">{install.command}</code> {install.exitCode === undefined ? "(ran out of time)" : `(exit code ${install.exitCode})`}
        </li>
      ))}
      {blocked && blocked.sites.length > 0 && (
        <li className="wrap-anywhere"><span className="font-medium text-foreground">Blocked while working:</span> {blocked.sites.join(", ")}</li>
      )}
    </ul>
  );
}
