import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { agentNames, bridgeCommandFor, type BridgeCommandAgent, type BridgeCommandOverview } from "../../bridgeCommand";
import { friendlyError } from "../../errors";
import { handoffLabel } from "../../handoff";
import { HarnessMark } from "../harnessMarks";
import { GhostButton, SettingsGroup, SettingsRow, StatusPill, Switch } from "./kit";

/** A copy of Bridge outside Applications can't tell: the command starts the other one. */
const isUnknown = (agent: BridgeCommandAgent, overview: BridgeCommandOverview) => !!overview.unavailable && agent.state === "outdated";

function said(agent: BridgeCommandAgent, unknown: boolean): string {
  if (unknown) return "Open Bridge from your Applications folder to check this one.";
  if (agent.state === "blocked") return agent.reason;
  if (agent.state !== "installed") return "Bridge's files for this agent are missing or old.";
  return agent.id === "codex" ? "Type $bridge. Codex asks about the new hook once: choose Trust." : `Type ${bridgeCommandFor(agent.id)}.`;
}

/** `/bridge` in the other agents on this computer. The desktop app only. */
export function BridgeCommandSetting() {
  const [overview, setOverview] = useState<BridgeCommandOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const turn = async (on: boolean) => {
    setBusy(true);
    setError("");
    try {
      setOverview(await bridgeApi.turnBridgeCommand(on));
    } catch (caught) {
      setError(friendlyError(caught, on ? "Bridge couldn't add the command." : "Bridge couldn't remove the command."));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let live = true;
    bridgeApi.bridgeCommandStatus().then(
      status => { if (live) setOverview(status); },
      caught => { if (live) setError(friendlyError(caught, "Bridge couldn't read the command.")); },
    );
    return () => { live = false; };
  }, []);
  if (!overview && !error) return null;
  // Turned off, only an agent Bridge could not clean up has something to say.
  const shown = overview?.agents.filter(agent => (overview.on ? true : agent.state === "blocked")) ?? [];
  const broken = !!overview?.on && !overview.unavailable && overview.agents.some(agent => agent.state !== "installed");
  return <SettingsGroup label="Bridge in other agents" anchor="bridge-command">
    {overview && <SettingsRow
      label="Bridge command"
      description={overview.unavailable
        ?? (overview.agents.length ? `Type it in ${agentNames(overview.agents)}, and that chat opens in Bridge as a copy.` : "Bridge found no Claude Code, Codex or OpenCode on this computer.")}
      control={<>
        {broken && <GhostButton busy={busy} disabled={busy} onClick={() => void turn(true)}>Repair</GhostButton>}
        <Switch label="Bridge command in other agents" checked={overview.on} disabled={busy || (!overview.on && (!!overview.unavailable || !overview.agents.length))} onChange={on => void turn(on)} />
      </>}
    />}
    {overview && shown.map(agent => <SettingsRow
      key={agent.id}
      indent
      lead={<HarnessMark harness={agent.id} size={14} />}
      label={handoffLabel(agent.id)}
      description={said(agent, isUnknown(agent, overview))}
      control={isUnknown(agent, overview) ? <StatusPill>Not checked</StatusPill>
        : <StatusPill tone={agent.state === "installed" ? "success" : "warning"}>{agent.state === "installed" ? "Ready" : "Needs attention"}</StatusPill>}
    />)}
    {error && <SettingsRow label={<span role="alert" className="text-destructive">{error}</span>} />}
  </SettingsGroup>;
}
