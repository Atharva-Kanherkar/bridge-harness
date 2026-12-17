import { ATTENTION_KINDS, useAttentionSettings, writeAttentionSettings, type AttentionSettingKind, type Channels } from "../../attentionSettings";
import { playAttentionSound } from "../../attentionSound";
import type { BannerPermission, BannerPermissionStatus } from "../../nativeNotify";
import { useBannerPermission } from "../../useBannerPermission";
import { Field, GhostButton, SettingsGroup, SettingsPage, SettingsRow, StatusPill, Switch, type PillTone } from "./kit";
import { Moon, Volume2 } from "lucide-react";
import { Button } from "@/components/ui/button";

const KIND_COPY: Record<AttentionSettingKind, { label: string; description: string }> = {
  needsYou: { label: "Needs you", description: "A chat or one of its agents needs your answer or approval." },
  posted: { label: "An agent asks for you", description: "An agent has a blocker or a decision, in its own words." },
  escalation: { label: "A result is waiting", description: "A worker's update arrived after its agent stopped." },
  failed: { label: "Turn failed", description: "A chat ended with an error." },
  finished: { label: "Turn completed", description: "A chat finished its turn." },
};

const CHANNELS: { key: keyof Channels; label: string }[] = [
  { key: "toast", label: "Toast" },
  { key: "banner", label: "Banner" },
  { key: "sound", label: "Sound" },
];

const BANNER_COPY: Record<BannerPermissionStatus, { pill: string; tone: PillTone; description: (appName: string) => string }> = {
  allowed: { pill: "On", tone: "success", description: () => "macOS shows them over other apps, fullscreen ones included, while Bridge is in the background." },
  off: { pill: "Off", tone: "warning", description: appName => `Turned off for ${appName} in System Settings, so only toasts and sounds reach you.` },
  notAsked: { pill: "Not asked", tone: "neutral", description: () => "macOS has not asked yet. Allow them so Bridge can reach you while you are in another app." },
  unavailable: { pill: "Unavailable", tone: "neutral", description: () => "This build of Bridge cannot reach Notification Center." },
};

const COLUMNS = "@min-[580px]/settings:grid-cols-[minmax(0,1fr)_85px_85px_85px_52px] items-center";

/** Whether macOS shows the banners at all: switched on below is not enough if macOS blocks them. */
function MacBannersGroup({ permission, onAsk, onOpenSettings, onTest }: {
  permission: BannerPermission; onAsk: () => void; onOpenSettings: () => void; onTest: () => void;
}) {
  const copy = BANNER_COPY[permission.status];
  const action = {
    allowed: <GhostButton onClick={onTest}>Send test banner</GhostButton>,
    off: <GhostButton onClick={onOpenSettings}>Open System Settings</GhostButton>,
    notAsked: <GhostButton onClick={onAsk}>Allow banners</GhostButton>,
    unavailable: null,
  }[permission.status];
  return <SettingsGroup anchor="macos-banners">
    <SettingsRow
      label="Banners from macOS"
      description={copy.description(permission.appName)}
      adornment={<StatusPill tone={copy.tone}>{copy.pill}</StatusPill>}
      control={action}
    />
  </SettingsGroup>;
}

/** Which notices reach you, and how. Nothing is shown for the chat you are looking at. */
export function NotificationsPage() {
  const settings = useAttentionSettings();
  const banners = useBannerPermission();
  const setChannel = (kind: AttentionSettingKind, channel: keyof Channels, value: boolean) => {
    writeAttentionSettings({ ...settings, kinds: { ...settings.kinds, [kind]: { ...settings.kinds[kind], [channel]: value } } });
  };
  const setQuiet = (change: Partial<typeof settings.quietHours>) => {
    writeAttentionSettings({ ...settings, quietHours: { ...settings.quietHours, ...change } });
  };
  return <SettingsPage title="Notifications" description="Toasts appear in Bridge. Banners appear in macOS when Bridge is in the background. Nothing is shown for the chat you are looking at.">
    <section data-settings-row="notices" aria-label="Notices" className="scroll-mt-6">
      {/* Names head the columns once there is room. Narrower, each switch
          carries its own name again, so no switch is ever unlabelled. */}
      <div aria-hidden="true" className={`${COLUMNS} mb-1 hidden text-meta font-medium text-foreground/65 @min-[580px]/settings:grid`}>
        <span>Event</span>{CHANNELS.map(channel => <span key={channel.key}>{channel.label}</span>)}<span>Test</span>
      </div>
      <ul className="divide-y divide-foreground/8 border-b border-foreground/8">
        {ATTENTION_KINDS.map(kind => <li key={kind} className={`${COLUMNS} flex min-h-[69px] flex-wrap items-center gap-x-5 gap-y-3 py-3 @min-[580px]/settings:grid @min-[580px]/settings:gap-x-0`}>
          <div className="min-w-0 basis-full pr-6 @min-[580px]/settings:basis-auto">
            <p className="text-ui font-medium text-foreground">{KIND_COPY[kind].label}</p>
            <p className="mt-1 text-meta text-foreground/65">{KIND_COPY[kind].description}</p>
          </div>
          {CHANNELS.map(channel => <span key={channel.key} className="flex items-center gap-2 text-meta text-foreground/70">
            <Switch checked={settings.kinds[kind][channel.key]} onChange={value => setChannel(kind, channel.key, value)} label={`${channel.label} for ${KIND_COPY[kind].label}`} />
            <span aria-hidden="true" className="@min-[580px]/settings:hidden">{channel.label}</span>
          </span>)}
          <Button variant="ghost" size="icon" className="-ml-1.5" aria-label={`Play the ${KIND_COPY[kind].label} sound`} tooltip="Play sound" onClick={() => playAttentionSound(kind)}><Volume2 aria-hidden="true" /></Button>
        </li>)}
      </ul>
    </section>
    {banners.permission && <MacBannersGroup permission={banners.permission} onAsk={banners.ask} onOpenSettings={banners.openSettings} onTest={banners.sendTest} />}
    <SettingsGroup anchor="quiet-hours">
      <SettingsRow
        lead={<Moon size={17} strokeWidth={1.6} aria-hidden="true" />}
        label="Quiet hours"
        description="Mute banners and sounds during a time range. Toasts still appear in Bridge."
        control={<Switch checked={settings.quietHours.enabled} onChange={enabled => setQuiet({ enabled })} label="Quiet hours" />}
      />
      {settings.quietHours.enabled && <>
        <SettingsRow label="From" indent
          control={<Field type="time" width="w-28" value={settings.quietHours.start} label="Quiet hours start" onChange={start => start && setQuiet({ start })} />} />
        <SettingsRow label="Until" indent
          control={<Field type="time" width="w-28" value={settings.quietHours.end} label="Quiet hours end" onChange={end => end && setQuiet({ end })} />} />
      </>}
    </SettingsGroup>
  </SettingsPage>;
}
