import { useState } from "react";
import { Settings2 } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { defaultsFromSettings, settingSourceLabel } from "../chatDefaults";
import type { ActiveTurnInput, ResolvedChatSettings } from "../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";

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
  const row = "w-full justify-start px-2 text-foreground";
  return <details className="relative shrink-0">
    <summary aria-label="Chat settings" className="flex h-8 cursor-pointer list-none items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent"><Settings2 size={14} aria-hidden="true" /><span className="sr-only">Chat settings</span></summary>
    <div className="u-glass-popover absolute bottom-full right-0 z-30 mb-2 flex w-80 max-w-[calc(100vw-1rem)] flex-col rounded-float border border-border p-1.5 text-ui">
      <div className="flex flex-col gap-1.5 px-2 pb-2 pt-1.5">
        <div className="flex items-center justify-between gap-3">
          <span className="min-w-0 truncate">While running</span>
          <Segmented label="Chat input while running" disabled={disabled || busy || !settings} value={settings?.activeTurnInput ?? "steer"} options={[{ value: "steer", label: "Steer" }, { value: "queue", label: "Queue" }]} onChange={onInputChange} />
        </div>
        {settings && <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <dt>Model</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.model)}</dd>
          <dt>Access</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.access)}</dd>
        </dl>}
      </div>
      <div className="my-1 h-px bg-border" />
      {onContinue && <Button variant="quiet" size="xs" className={row} onClick={onContinue}>Change agent or mode in a continuation…</Button>}
      {settings?.projectId && <Button variant="quiet" size="xs" className={row} disabled={disabled || busy} onClick={() => void save(settings.projectId!)}>Save as this project's defaults</Button>}
      <Button variant="quiet" size="xs" className={row} disabled={disabled || busy || !settings} onClick={() => void save(null)}>Save as application defaults</Button>
      <Button variant="quiet" size="xs" className={row} onClick={onOpenDefaults}>Edit new chat defaults…</Button>
      {notice && <p role="status" className="px-2 pb-1 pt-1.5 text-xs text-muted-foreground">{notice}</p>}
    </div>
  </details>;
}
