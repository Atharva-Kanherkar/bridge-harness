// The capability set every account of an agent shares: the own login's
// skills, plugins, MCP servers and instructions, which Bridge links into each
// account's folder before a chat starts. An item only one account has is
// listed with Share, which moves it into the shared set; nothing is deleted.

import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type {
  AccountCapabilities, AccountOnlyCapability, SharedCapabilities, SharedCapabilityKind,
} from "../../protocol/generated/protocol";
import { SkeletonRows } from "../ui/skeleton";
import { Tip } from "../ui/tooltip";
import { SettingsBlockRow, SettingsGroup, SettingsRow, StatusPill, TextButton } from "./kit";

type SharedApi = Pick<typeof bridgeApi, "getSharedCapabilities" | "adoptSharedCapability">;

const KIND_LABEL: Record<SharedCapabilityKind, [string, string]> = {
  skill: ["skill", "skills"],
  command: ["command", "commands"],
  agent: ["subagent", "subagents"],
  outputStyle: ["output style", "output styles"],
  instructions: ["instructions", "instructions"],
  mcpServer: ["MCP server", "MCP servers"],
  plugin: ["plugin", "plugins"],
  prompt: ["prompt", "prompts"],
};

const SUMMARY_ORDER: SharedCapabilityKind[] = ["skill", "plugin", "mcpServer", "command", "agent", "outputStyle", "prompt"];

/** "84 skills · 7 plugins · 3 MCP servers · CLAUDE.md" */
export function sharedSummary(view: SharedCapabilities): string {
  const parts = SUMMARY_ORDER.flatMap(kind => {
    const count = view.shared.filter(item => item.kind === kind).length;
    if (!count) return [];
    const [one, many] = KIND_LABEL[kind];
    return [`${count} ${count === 1 ? one : many}`];
  });
  const instructions = view.shared.find(item => item.kind === "instructions");
  if (instructions) parts.push(instructions.name);
  return parts.length ? parts.join(" · ") : "Nothing installed yet";
}

function accountLine(account: AccountCapabilities, agent: string): string {
  const kept = account.kept.map(item => item.charAt(0).toLowerCase() + item.slice(1)).join(", ");
  if (account.layout === "shadowHome") return `Uses your own ${agent} home directly. Keeps its own ${kept}.`;
  if (account.layout === "ownFolder") return "Uses your own folder.";
  return `Sees everything above. Keeps its own ${kept}.`;
}

export function SharedCapabilitiesSettings({ harness, label, accountKey, api = bridgeApi }: {
  harness: "claude" | "codex";
  label: string;
  /** Changes when the account list changes, so the view is read again. */
  accountKey: string;
  api?: SharedApi;
}) {
  const [view, setView] = useState<SharedCapabilities>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [shared, setShared] = useState<string>();
  const ticket = useRef(0);

  const read = useCallback(() => {
    const mine = ++ticket.current;
    api.getSharedCapabilities(harness).then(
      next => { if (mine === ticket.current) { setView(next); setError(undefined); } },
      caught => { if (mine === ticket.current) setError(friendlyError(caught, "Couldn't read what your accounts share.")); },
    );
  }, [api, harness]);

  useEffect(() => {
    read();
    return () => { ticket.current += 1; };
  }, [read, accountKey]);

  const adopt = async (account: AccountCapabilities, item: AccountOnlyCapability) => {
    const key = `${account.id}:${item.kind}:${item.name}`;
    setBusy(key);
    setError(undefined);
    setShared(undefined);
    try {
      const next = await api.adoptSharedCapability(harness, account.id, item.kind, item.name);
      ticket.current += 1;
      setView(next);
      setShared(`${item.name} is shared with every ${label} account now.`);
    } catch (caught) {
      setError(friendlyError(caught, `Couldn't share ${item.name}.`));
    } finally {
      setBusy(undefined);
    }
  };

  return <SettingsGroup label="Shared with all accounts" note="Install once, every account has it">
    {view ? <SettingsRow
      label="Skills, plugins, MCP servers and instructions"
      description={<>
        {sharedSummary(view)}
        <Tip label={view.sharedHome}><span className="block truncate font-mono text-caption">from {view.sharedHome}</span></Tip>
      </>}
      control={<StatusPill>Your own login</StatusPill>}
    /> : !error && <SkeletonRows label="Loading what every account shares" rows={1} trailing framed={false} />}
    {view?.accounts.map(account => <AccountRows
      key={account.id}
      account={account}
      agent={label}
      busy={busy}
      onAdopt={item => void adopt(account, item)}
    />)}
    {shared && <SettingsBlockRow><p role="status" className="text-meta text-foreground">{shared}</p></SettingsBlockRow>}
    {error && <SettingsBlockRow><p role="alert" className="text-meta text-destructive">{error}</p></SettingsBlockRow>}
  </SettingsGroup>;
}

function AccountRows({ account, agent, busy, onAdopt }: {
  account: AccountCapabilities;
  agent: string;
  busy?: string;
  onAdopt: (item: AccountOnlyCapability) => void;
}) {
  return <>
    <SettingsRow label={account.label} description={accountLine(account, agent)} />
    {account.onlyHere.length > 0 && <SettingsBlockRow
      label={`Only on ${account.label}`}
      description="Share one to give it to every account. Nothing is deleted."
    >
      <ul className="flex flex-col gap-1">
        {account.onlyHere.map(item => {
          const key = `${account.id}:${item.kind}:${item.name}`;
          return <li key={key} className="flex min-h-7 items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-meta text-foreground">{item.name}</span>
            <span className="text-meta text-muted-foreground">{KIND_LABEL[item.kind][0]}</span>
            {item.status === "adoptable"
              ? <TextButton disabled={!!busy} busy={busy === key} ariaLabel={`Share ${item.name} with every account`}
                  onClick={() => onAdopt(item)}>Share</TextButton>
              : <StatusPill tone="warning">Differs from the shared copy</StatusPill>}
          </li>;
        })}
      </ul>
    </SettingsBlockRow>}
  </>;
}
