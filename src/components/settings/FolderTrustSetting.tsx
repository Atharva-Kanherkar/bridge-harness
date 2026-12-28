import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { SettingsGroup, SettingsRow, Switch } from "./kit";

/** The project folders the person answered for. A chat cannot change them. */
export function FolderTrustSetting() {
  const [answers, setAnswers] = useState<Record<string, boolean>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void bridgeApi.getAppPreferences().then(prefs => { if (live) setAnswers(prefs.values.folderTrust ?? {}); }, () => { if (live) setAnswers({}); });
    return () => { live = false; };
  }, []);
  const save = async (folder: string, trusted: boolean) => {
    setBusy(true);
    setError("");
    try {
      const saved = await bridgeApi.saveAppPreferences({ folderTrust: { [folder]: trusted } });
      setAnswers(saved.values.folderTrust ?? {});
    } catch (caught) {
      setError(friendlyError(caught, "Couldn't save the folder setting."));
    } finally {
      setBusy(false);
    }
  };
  const folders = Object.entries(answers ?? {});
  return <SettingsGroup anchor="folder-trust" label="Trusted folders" note="Applies the next time Claude starts">
    {folders.length === 0
      ? <SettingsRow label={<span className="font-normal text-foreground/65">Bridge asks the first time you start a Claude chat in a project with its own CLAUDE.md or settings.</span>} />
      : folders.map(([folder, trusted]) => <SettingsRow
          key={folder}
          label={<span className="font-mono text-meta font-normal">{folder}</span>}
          description={trusted ? "Claude loads this folder's CLAUDE.md, settings and hooks." : "Claude skips this folder's CLAUDE.md, settings and hooks."}
          control={<Switch label={`Trust ${folder}`} checked={trusted} disabled={busy} onChange={next => void save(folder, next)} />}
        />)}
    {error && <SettingsRow label={<span role="alert" className="text-destructive">{error}</span>} />}
  </SettingsGroup>;
}
