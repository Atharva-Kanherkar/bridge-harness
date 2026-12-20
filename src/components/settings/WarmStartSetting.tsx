import { useState } from "react";
import { friendlyError } from "../../errors";
import { useWarmStart, warmStartCost } from "../../warmStart";
import { SettingsRow, Switch } from "./kit";

/** An installed ACP agent's warm-start choice, the same one the new-chat dialog asks. */
export function WarmStartSetting({ agent, name }: { agent: string; name: string }) {
  const { choices, choose } = useWarmStart();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (on: boolean) => {
    setBusy(true);
    setError("");
    try {
      await choose(agent, on);
    } catch (caught) {
      setError(friendlyError(caught, `Couldn't save the ${name} setting.`));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <SettingsRow
      label="Start while you type"
      description={`Saves about 2 seconds on each new chat. ${warmStartCost(name)}`}
      control={<Switch
        label={`Start ${name} while you type`}
        checked={choices?.[agent] === true}
        disabled={busy || choices === undefined}
        onChange={next => void save(next)}
      />}
    />
    {error && <SettingsRow label={<span role="alert" className="text-destructive">{error}</span>} />}
  </>;
}
