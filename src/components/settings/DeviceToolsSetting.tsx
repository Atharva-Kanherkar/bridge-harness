import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { SettingsGroup, SettingsRow, Switch } from "./kit";

/** The person's own opt-in for chats using Android devices. Off by default,
 *  on this Mac only, and a chat cannot change it. */
export function DeviceToolsSetting() {
  const [allowed, setAllowed] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void bridgeApi.getAppPreferences().then(prefs => { if (current) setAllowed(prefs.values.allowDeviceTools === true); }, () => { if (current) setAllowed(false); });
    return () => { current = false; };
  }, []);
  const save = async (next: boolean) => {
    setBusy(true); setError("");
    try {
      const saved = await bridgeApi.saveAppPreferences({ allowDeviceTools: next });
      setAllowed(saved.values.allowDeviceTools === true);
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't save the device setting."));
    } finally {
      setBusy(false);
    }
  };
  return <SettingsGroup anchor="device-tools" label="Android devices" note="Off by default">
    <SettingsRow
      label="Let chats use Android devices"
      description="Chats can see the screen, tap, type, install apps and read logs on any emulator or phone connected to this Mac. What they see goes to the model."
      control={<Switch label="Let chats use Android devices" checked={allowed === true} disabled={busy || allowed === undefined} onChange={next => void save(next)} />}
    />
    {error && <SettingsRow label={<span role="alert" className="text-destructive">{error}</span>} />}
  </SettingsGroup>;
}
