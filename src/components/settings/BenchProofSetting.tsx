import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { SettingsGroup, SettingsRow, Switch } from "./kit";

/** Lets a benchmark pay for a fourth way to grade. Off by default, on this Mac
 *  only. Core refuses the search while this is off. */
export function BenchProofSetting() {
  const [on, setOn] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void bridgeApi.getAppPreferences().then(prefs => { if (current) setOn(prefs.values.benchProof === true); }, () => { if (current) setOn(false); });
    return () => { current = false; };
  }, []);
  const save = async (next: boolean) => {
    setBusy(true); setError("");
    try {
      const saved = await bridgeApi.saveAppPreferences({ benchProof: next });
      setOn(saved.values.benchProof === true);
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't save the benchmark setting."));
    } finally {
      setBusy(false);
    }
  };
  return <SettingsGroup anchor="bench-search" label="Benchmarks" note="Off by default">
    <SettingsRow
      label="Search for counterexamples (experimental)"
      description="When nothing else failed a chat, a model of another company writes new tests from your request. It costs more for each chat. Finding none is evidence, not proof."
      control={<Switch label="Search for counterexamples" checked={on === true} disabled={busy || on === undefined} onChange={next => void save(next)} />}
    />
    {error && <SettingsRow label={<span role="alert" className="text-destructive">{error}</span>} />}
  </SettingsGroup>;
}
