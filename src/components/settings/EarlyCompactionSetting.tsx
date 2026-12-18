import { EARLY_COMPACTION_DESCRIPTION, useEarlyCompaction } from "../../earlyCompaction";
import { SettingsGroup, SettingsRow, Switch } from "./kit";

export function EarlyCompactionSetting() {
  const { view, error, busy, set } = useEarlyCompaction();
  return <SettingsGroup label="Context" note="On by default">
    <SettingsRow
      anchor="early-compaction"
      label="Early compaction"
      description={EARLY_COMPACTION_DESCRIPTION}
      control={<Switch
        label="Early compaction"
        checked={view?.globalEnabled === true}
        disabled={busy || !view}
        onChange={next => set(next)}
      />}
    />
    {error && <SettingsRow label={<span role="alert" className="text-destructive">{error}</span>} />}
  </SettingsGroup>;
}
