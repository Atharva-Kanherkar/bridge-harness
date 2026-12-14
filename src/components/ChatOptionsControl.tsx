import { useState } from "react";
import { Settings2 } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { defaultsFromSettings, settingSourceLabel } from "../chatDefaults";
import type { ActiveTurnInput, ResolvedChatSettings } from "../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";
import { Separator } from "@/components/ui/separator";

export function ChatOptionsControl({ settings, disabled, onInputChange, onContinue, onOpenDefaults }: {
  settings?: ResolvedChatSettings; disabled?: boolean; onInputChange: (value: ActiveTurnInput) => void; onContinue?: () => void; onOpenDefaults: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();

  const save = async (projectId: string | null) => {
    if (!settings) return;
    setBusy(true); setNotice(undefined);
    try {
      const view = await bridgeApi.getChatDefaults(projectId);
      await bridgeApi.saveChatDefaults({ projectId, expectedRevision: (projectId ? view.project : view.application)?.revision ?? 0, defaults: defaultsFromSettings(settings) });
      setNotice(projectId ? "Saved for future chats in this project" : "Saved for future chats");
    } catch (error) { setNotice(friendlyError(error, "Couldn't save these settings as defaults.")); }
    finally { setBusy(false); }
  };
  return <Popover>
    <PopoverTrigger render={<Button variant="ghost" size="icon" tooltip="Chat settings" aria-label="Chat settings" />}>
      <Settings2 aria-hidden="true" />
    </PopoverTrigger>
    <PopoverPopup side="top" align="end" className="w-80">
      <div className="flex flex-col gap-1.5 pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 truncate text-ui">While running</span>
          <Segmented label="Chat input while running" disabled={disabled || busy || !settings} value={settings?.activeTurnInput ?? "steer"} options={[{ value: "steer", label: "Steer" }, { value: "queue", label: "Queue" }]} onChange={onInputChange} />
        </div>
        {settings && <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <dt>Model</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.model)}</dd>
          <dt>Access</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.access)}</dd>
        </dl>}
      </div>
      <Separator className="my-1" />
      {onContinue && <RowButton onClick={onContinue}>Change agent or mode in a continuation…</RowButton>}
      {settings?.projectId && <RowButton disabled={disabled || busy} onClick={() => void save(settings.projectId!)}>Save as this project's defaults</RowButton>}
      <RowButton disabled={disabled || busy || !settings} onClick={() => void save(null)}>Save as application defaults</RowButton>
      <RowButton onClick={onOpenDefaults}>Edit new chat defaults…</RowButton>
      {notice && <p role="status" className="pt-1.5 text-xs text-muted-foreground">{notice}</p>}
    </PopoverPopup>
  </Popover>;
}
